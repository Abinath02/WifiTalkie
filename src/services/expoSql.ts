import * as SQLite from 'expo-sqlite';

import { CONNECTION_PRAGMAS_SQL } from '../data/migrations';
import {
  toTightUint8Array,
  type SqlBindValue,
  type SqlDatabase,
  type SqlExecutor,
  type SqlRunResult,
} from '../data/sql';

const MAX_PREPARED_STATEMENTS = 32;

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

function isCacheableSql(sql: string): boolean {
  const trimmed = sql.trimStart();
  if (trimmed.length === 0) {
    return false;
  }
  // Never cache PRAGMA statements across journal/schema state transitions.
  return !/^PRAGMA\b/i.test(trimmed);
}

/**
 * Opens an `expo-sqlite` database wrapped behind the platform-neutral `SqlDatabase` interface.
 *
 * Performance & safety design:
 * - Serializes ALL operations (`exec`, `run`, `all`, `transaction`, `close`) through a single
 *   in-process FIFO async queue on the primary `nativeDb` handle. This guarantees exclusive
 *   transactions via `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` without spawning and tearing
 *   down a separate native connection per transaction (`withExclusiveTransactionAsync`).
 * - Reuses compiled `SQLiteStatement` handles via a bounded LRU cache (`MAX_PREPARED_STATEMENTS`)
 *   so repeated queries avoid per-call `prepareAsync` + `finalizeAsync` bridge round trips.
 */
export async function openExpoSqlDatabase(databaseName: string): Promise<SqlDatabase> {
  const nativeDb = await SQLite.openDatabaseAsync(databaseName);
  // Apply per-connection durability & safety PRAGMAs on EVERY open (synchronous=FULL, foreign_keys=ON, busy_timeout=5000).
  await nativeDb.execAsync(CONNECTION_PRAGMAS_SQL);
  const stmtCache = new Map<string, SQLite.SQLiteStatement>();
  let opQueue: Promise<void> = Promise.resolve();

  const enqueue = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = opQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    opQueue = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const getOrPrepare = async (sql: string): Promise<SQLite.SQLiteStatement> => {
    const existing = stmtCache.get(sql);
    if (existing !== undefined) {
      // Refresh LRU position.
      stmtCache.delete(sql);
      stmtCache.set(sql, existing);
      return existing;
    }
    const prepared = await nativeDb.prepareAsync(sql);
    stmtCache.set(sql, prepared);
    if (stmtCache.size > MAX_PREPARED_STATEMENTS) {
      const oldestKey = stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = stmtCache.get(oldestKey);
        stmtCache.delete(oldestKey);
        if (oldest !== undefined) {
          try {
            await oldest.finalizeAsync();
          } catch {
            // Ignore finalize error on evicted statement.
          }
        }
      }
    }
    return prepared;
  };

  const evictBrokenStatement = async (sql: string, stmt: SQLite.SQLiteStatement): Promise<void> => {
    if (stmtCache.get(sql) === stmt) {
      stmtCache.delete(sql);
    }
    try {
      await stmt.finalizeAsync();
    } catch {
      // Ignore finalize error.
    }
  };

  const finalizeAllStatements = async (): Promise<void> => {
    const entries = Array.from(stmtCache.values());
    stmtCache.clear();
    for (let i = 0; i < entries.length; i += 1) {
      try {
        await entries[i].finalizeAsync();
      } catch {
        // Ignore finalize error during close.
      }
    }
  };

  const rawExec: SqlExecutor = {
    async exec(sql: string): Promise<void> {
      await nativeDb.execAsync(sql);
    },
    async run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      const bound = normalizeParams(params);
      if (!isCacheableSql(sql)) {
        const res = await nativeDb.runAsync(sql, bound);
        return { changes: res.changes, lastInsertRowId: res.lastInsertRowId };
      }
      const stmt = await getOrPrepare(sql);
      try {
        const res = await stmt.executeAsync(bound);
        return { changes: res.changes, lastInsertRowId: res.lastInsertRowId };
      } catch (err) {
        await evictBrokenStatement(sql, stmt);
        throw err;
      }
    },
    async all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      const bound = normalizeParams(params);
      if (!isCacheableSql(sql)) {
        return nativeDb.getAllAsync<T>(sql, bound);
      }
      const stmt = await getOrPrepare(sql);
      try {
        const res = await stmt.executeAsync<T>(bound);
        return await res.getAllAsync();
      } catch (err) {
        await evictBrokenStatement(sql, stmt);
        throw err;
      }
    },
  };

  return {
    exec(sql: string): Promise<void> {
      return enqueue(() => rawExec.exec(sql));
    },
    run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult> {
      return enqueue(() => rawExec.run(sql, params));
    },
    all<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly SqlBindValue[]
    ): Promise<T[]> {
      return enqueue(() => rawExec.all<T>(sql, params));
    },
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return enqueue(async () => {
        await nativeDb.execAsync('BEGIN IMMEDIATE');
        try {
          const result = await fn(rawExec);
          await nativeDb.execAsync('COMMIT');
          return result;
        } catch (err) {
          try {
            await nativeDb.execAsync('ROLLBACK');
          } catch {
            // SQLite may have already rolled back; preserve original error.
          }
          throw err;
        }
      });
    },
    async close(): Promise<void> {
      await enqueue(async () => {
        await finalizeAllStatements();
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
