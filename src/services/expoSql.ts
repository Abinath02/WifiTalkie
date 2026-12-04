import * as SQLite from 'expo-sqlite';

import {
  toTightUint8Array,
  type SqlBindValue,
  type SqlDatabase,
  type SqlExecutor,
  type SqlRunResult,
} from '../data/sql';

function normalizeParams(params?: readonly SqlBindValue[]): SQLite.SQLiteBindValue[] {
  if (!params || params.length === 0) {
    return [];
  }
  const out: SQLite.SQLiteBindValue[] = new Array(params.length);
  for (let i = 0; i < params.length; i += 1) {
    const value = params[i];
    out[i] = value instanceof Uint8Array ? toTightUint8Array(value) : value;
  }
  return out;
}

function wrapExecutor(handle: SQLite.SQLiteDatabase): SqlExecutor {
  return {
    async exec(sql: string): Promise<void> {
      await handle.execAsync(sql);
    },
    async run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      const res = await handle.runAsync(sql, normalizeParams(params));
      return {
        changes: res.changes,
        lastInsertRowId: res.lastInsertRowId,
      };
    },
    async all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      return handle.getAllAsync<T>(sql, normalizeParams(params));
    },
  };
}

/**
 * Opens an `expo-sqlite` database wrapped behind the platform-neutral `SqlDatabase` interface.
 * Serializes `transaction()` calls through an in-process FIFO async queue on top of
 * `withExclusiveTransactionAsync` so concurrent writers never collide with `SQLITE_BUSY`.
 */
export async function openExpoSqlDatabase(databaseName: string): Promise<SqlDatabase> {
  const nativeDb = await SQLite.openDatabaseAsync(databaseName);
  const rootExec = wrapExecutor(nativeDb);
  let txQueue: Promise<void> = Promise.resolve();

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

  return {
    exec: rootExec.exec,
    run: rootExec.run,
    all: rootExec.all,
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return enqueue(async () => {
        let result!: T;
        await nativeDb.withExclusiveTransactionAsync(async (txn) => {
          result = await fn(wrapExecutor(txn));
        });
        return result;
      });
    },
    async close(): Promise<void> {
      await enqueue(async () => {
        await nativeDb.closeAsync();
      });
    },
  };
}

/**
 * Deletes an `expo-sqlite` database file (and its WAL/SHM sidecars).
 */
export async function deleteExpoSqlDatabase(databaseName: string): Promise<void> {
  await SQLite.deleteDatabaseAsync(databaseName);
}
