/**
 * Platform-neutral SQLite database interface for `src/data`.
 * Must NOT import `expo-sqlite` or any platform-specific module.
 */

export type SqlBindValue = string | number | Uint8Array | null;

export interface SqlRunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface SqlExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult>;
  all<T extends Record<string, unknown>>(
    sql: string,
    params?: readonly SqlBindValue[]
  ): Promise<T[]>;
}

export interface SqlDatabase extends SqlExecutor {
  /**
   * Executes `fn` inside an exclusive atomic transaction.
   * Commits on resolve, rolls back on throw.
   */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Normalizes a Uint8Array to a tightly backed buffer (byteOffset === 0, full buffer)
 * so native SQLite bridges never serialize bytes outside a subarray view.
 */
export function toTightUint8Array(bytes: Uint8Array): Uint8Array {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes;
  }
  return bytes.slice();
}

/**
 * Converts a SQLite BLOB cell returned by either expo-sqlite or node:sqlite into a fresh Uint8Array.
 */
export function fromSqlBlob(value: unknown, columnName: string): Uint8Array {
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value).slice();
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError(`Expected BLOB Uint8Array for column "${columnName}"`);
}
