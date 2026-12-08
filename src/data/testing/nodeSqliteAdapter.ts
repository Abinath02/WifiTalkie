import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { CONNECTION_PRAGMAS_SQL } from '../migrations';
import {
  toTightUint8Array,
  type SqlBindValue,
  type SqlDatabase,
  type SqlExecutor,
  type SqlRunResult,
} from '../sql';

const NON_NULL_EMPTY_BLOB = new Uint8Array(new ArrayBuffer(1), 0, 0);

function toNodeParams(params?: readonly SqlBindValue[]): SQLInputValue[] {
  if (!params || params.length === 0) {
    return [];
  }
  return params.map((v) => {
    if (v instanceof Uint8Array) {
      return v.byteLength === 0 ? NON_NULL_EMPTY_BLOB : toTightUint8Array(v);
    }
    return v;
  });
}

export interface NodeSqlOptions {
  /** Optional fault injection hook invoked right before every `run()` inside a transaction. */
  onRun?: (sql: string, callIndex: number) => void;
}

export interface SqlStatementCounts {
  totalStatements: number;
  execCount: number;
  runCount: number;
  allCount: number;
  transactions: number;
  executedSql: string[];
}

export interface CountingSqlDatabase extends SqlDatabase {
  getCounts(): SqlStatementCounts;
  resetCounts(): void;
}

/**
 * Wraps any `SqlDatabase` (such as `openNodeSqlDatabase`) to count executed SQL statements
 * and committed transactions for performance regression tests.
 */
export function wrapCountingSqlDatabase(inner: SqlDatabase): CountingSqlDatabase {
  let execCount = 0;
  let runCount = 0;
  let allCount = 0;
  let transactions = 0;
  let executedSql: string[] = [];

  const wrapExec = (target: SqlExecutor): SqlExecutor => ({
    async exec(sql: string): Promise<void> {
      execCount += 1;
      executedSql.push(sql);
      await target.exec(sql);
    },
    async run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      runCount += 1;
      executedSql.push(sql);
      return target.run(sql, params);
    },
    async all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      allCount += 1;
      executedSql.push(sql);
      return target.all<T>(sql, params);
    },
  });

  const root = wrapExec(inner);

  return {
    exec: root.exec,
    run: root.run,
    all: root.all,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const result = await inner.transaction((tx) => fn(wrapExec(tx)));
      transactions += 1;
      return result;
    },
    close(): Promise<void> {
      return inner.close();
    },
    getCounts(): SqlStatementCounts {
      return {
        totalStatements: execCount + runCount + allCount,
        execCount,
        runCount,
        allCount,
        transactions,
        executedSql: [...executedSql],
      };
    },
    resetCounts(): void {
      execCount = 0;
      runCount = 0;
      allCount = 0;
      transactions = 0;
      executedSql = [];
    },
  };
}

/**
 * Jest/Node SQLite adapter backed by Node.js built-in `node:sqlite` (`DatabaseSync`, Node 24+).
 * Serializes `transaction()` through an in-process FIFO queue matching `expoSql.ts`.
 */
export function openNodeSqlDatabase(filePath: string, options?: NodeSqlOptions): SqlDatabase {
  const nativeDb = new DatabaseSync(filePath);
  // Apply per-connection durability & safety PRAGMAs on EVERY open (synchronous=FULL, foreign_keys=ON, busy_timeout=5000).
  nativeDb.exec(CONNECTION_PRAGMAS_SQL);
  let txQueue: Promise<void> = Promise.resolve();
  let runCallCount = 0;

  const makeExecutor = (inTx: boolean): SqlExecutor => ({
    async exec(sql: string): Promise<void> {
      nativeDb.exec(sql);
    },
    async run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      runCallCount += 1;
      if (inTx && options?.onRun) {
        options.onRun(sql, runCallCount);
      }
      const stmt = nativeDb.prepare(sql);
      const res = stmt.run(...toNodeParams(params));
      return {
        changes: Number(res.changes),
        lastInsertRowId: Number(res.lastInsertRowid),
      };
    },
    async all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      const stmt = nativeDb.prepare(sql);
      const rows = stmt.all(...toNodeParams(params));
      return rows.map((row) => ({ ...row }) as T);
    },
  });

  const enqueue = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = txQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    txQueue = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const rootExec = makeExecutor(false);
  const txExec = makeExecutor(true);

  return {
    exec(sql: string): Promise<void> {
      return enqueue(() => rootExec.exec(sql));
    },
    run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      return enqueue(() => rootExec.run(sql, params));
    },
    all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      return enqueue(() => rootExec.all<T>(sql, params));
    },
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return enqueue(async () => {
        nativeDb.exec('BEGIN IMMEDIATE');
        try {
          const result = await fn(txExec);
          nativeDb.exec('COMMIT');
          return result;
        } catch (err) {
          try {
            nativeDb.exec('ROLLBACK');
          } catch {
            // Ignore rollback error if transaction was already aborted.
          }
          throw err;
        }
      });
    },
    async close(): Promise<void> {
      await enqueue(async () => {
        nativeDb.close();
      });
    },
  };
}
