import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import {
  toTightUint8Array,
  type SqlBindValue,
  type SqlDatabase,
  type SqlExecutor,
  type SqlRunResult,
} from '../sql';

function toNodeParams(params?: readonly SqlBindValue[]): SQLInputValue[] {
  if (!params || params.length === 0) {
    return [];
  }
  return params.map((v) => (v instanceof Uint8Array ? toTightUint8Array(v) : v));
}

export interface NodeSqlOptions {
  /** Optional fault injection hook invoked right before every `run()` inside a transaction. */
  onRun?: (sql: string, callIndex: number) => void;
}

/**
 * Jest/Node SQLite adapter backed by Node.js built-in `node:sqlite` (`DatabaseSync`, Node 24+).
 * Serializes `transaction()` through an in-process FIFO queue matching `expoSql.ts`.
 */
export function openNodeSqlDatabase(filePath: string, options?: NodeSqlOptions): SqlDatabase {
  const nativeDb = new DatabaseSync(filePath);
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
    exec: rootExec.exec,
    run: rootExec.run,
    all: rootExec.all,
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
