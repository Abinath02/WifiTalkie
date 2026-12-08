import type { SqlDatabase, SqlExecutor } from './sql';

export const CURRENT_SCHEMA_VERSION = 1;

/**
 * Per-connection SQLite PRAGMAs applied on EVERY database open (before any queries).
 * These are purely per-connection in-memory settings and perform ZERO disk writes,
 * so opening a newer-schema database still preserves byte-for-byte immutability.
 *
 * `synchronous = FULL` is mandatory: with WAL + NORMAL, a power loss can roll back
 * recently committed transactions, which could lose our own last broadcast entry and
 * cause the next send to reuse its seq (author equivocation).
 */
export const CONNECTION_PRAGMAS_SQL = [
  'PRAGMA synchronous = FULL;',
  'PRAGMA foreign_keys = ON;',
  'PRAGMA busy_timeout = 5000;',
].join('\n');

export interface SqliteConnectionPragmas {
  synchronous: number;
  synchronousName: string;
  journalMode: string;
}

const SYNCHRONOUS_NAMES: Record<number, string> = {
  0: 'OFF',
  1: 'NORMAL',
  2: 'FULL',
  3: 'EXTRA',
};

export async function applyConnectionPragmas(db: SqlExecutor): Promise<void> {
  await db.exec(CONNECTION_PRAGMAS_SQL);
}

export async function readConnectionPragmas(db: SqlExecutor): Promise<SqliteConnectionPragmas> {
  const syncRows = await db.all<{ synchronous: number }>('PRAGMA synchronous;');
  const jmRows = await db.all<{ journal_mode: string }>('PRAGMA journal_mode;');
  const synchronous = syncRows.length > 0 ? Number(syncRows[0].synchronous) : -1;
  const synchronousName = SYNCHRONOUS_NAMES[synchronous] ?? `UNKNOWN(${synchronous})`;
  const journalMode = jmRows.length > 0 ? String(jmRows[0].journal_mode).toLowerCase() : 'unknown';
  return { synchronous, synchronousName, journalMode };
}

export type MigrateErrorReason = 'SCHEMA_TOO_NEW' | 'CORRUPT_SCHEMA_VERSION';

export type MigrateResult =
  | {
      ok: true;
      fromVersion: number;
      toVersion: number;
      appliedCount: number;
    }
  | {
      ok: false;
      reason: MigrateErrorReason;
      foundVersion: number;
      maxSupportedVersion: number;
    };

interface UserVersionRow extends Record<string, unknown> {
  user_version: number;
}

const SCHEMA_V1_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  room_id INTEGER NOT NULL,
  author BLOB NOT NULL,
  seq INTEGER NOT NULL,
  entry_hash BLOB NOT NULL,
  prev_hash BLOB NOT NULL,
  claimed_at INTEGER NOT NULL,
  kind INTEGER NOT NULL,
  payload BLOB NOT NULL,
  raw BLOB NOT NULL,
  PRIMARY KEY (room_id, author, seq)
);

CREATE INDEX IF NOT EXISTS idx_entries_timeline
  ON entries (room_id, claimed_at DESC, author DESC, seq DESC);

CREATE TABLE IF NOT EXISTS streams (
  room_id INTEGER NOT NULL,
  author BLOB NOT NULL,
  head INTEGER NOT NULL,
  head_hash BLOB NOT NULL,
  max_seq INTEGER NOT NULL,
  PRIMARY KEY (room_id, author)
);

CREATE TABLE IF NOT EXISTS conflicts (
  room_id INTEGER NOT NULL,
  author BLOB NOT NULL,
  seq INTEGER NOT NULL,
  hash_a BLOB NOT NULL,
  hash_b BLOB NOT NULL,
  PRIMARY KEY (room_id, author, seq)
);

CREATE TABLE IF NOT EXISTS certs (
  peer_id BLOB PRIMARY KEY NOT NULL,
  cert_hash BLOB NOT NULL,
  issued_at INTEGER NOT NULL,
  raw BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS revocations (
  revoked_peer_id BLOB PRIMARY KEY NOT NULL,
  rev_seq INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  raw BLOB NOT NULL
);
`;

interface SchemaMigration {
  toVersion: number;
  apply: (tx: SqlExecutor) => Promise<void>;
}

const MIGRATIONS: readonly SchemaMigration[] = [
  {
    toVersion: 1,
    apply: async (tx) => {
      await tx.exec(SCHEMA_V1_DDL);
      await tx.exec('PRAGMA user_version = 1;');
    },
  },
];

/**
 * Applies connection PRAGMAs (WAL, foreign_keys, synchronous, busy_timeout) and
 * migrates the schema up to `CURRENT_SCHEMA_VERSION`.
 *
 * If the database has a `user_version` NEWER than `CURRENT_SCHEMA_VERSION`,
 * returns `{ ok: false, reason: 'SCHEMA_TOO_NEW' }` and performs ZERO writes.
 */
export async function migrateDatabase(db: SqlDatabase): Promise<MigrateResult> {
  // Read user_version BEFORE any writes (including journal_mode changes) so a
  // newer-schema database is never modified on disk.
  const rows = await db.all<UserVersionRow>('PRAGMA user_version;');
  const rawVersion = rows.length > 0 ? rows[0].user_version : 0;

  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 0) {
    return {
      ok: false,
      reason: 'CORRUPT_SCHEMA_VERSION',
      foundVersion: typeof rawVersion === 'number' ? rawVersion : -1,
      maxSupportedVersion: CURRENT_SCHEMA_VERSION,
    };
  }

  if (rawVersion > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: 'SCHEMA_TOO_NEW',
      foundVersion: rawVersion,
      maxSupportedVersion: CURRENT_SCHEMA_VERSION,
    };
  }

  // Safe to configure persistent WAL mode and reinforce per-connection durability PRAGMAs now.
  await db.exec('PRAGMA journal_mode = WAL;');
  await applyConnectionPragmas(db);

  let current = rawVersion;
  let appliedCount = 0;

  for (let i = 0; i < MIGRATIONS.length; i += 1) {
    const migration = MIGRATIONS[i];
    if (current < migration.toVersion) {
      await db.transaction(async (tx) => {
        await migration.apply(tx);
      });
      current = migration.toVersion;
      appliedCount += 1;
    }
  }

  return {
    ok: true,
    fromVersion: rawVersion,
    toVersion: current,
    appliedCount,
  };
}

/**
 * Computes approximate database file size in bytes (`page_count * page_size`).
 */
export async function measureDatabaseSizeBytes(db: SqlDatabase): Promise<number> {
  try {
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Some in-memory databases ignore wal_checkpoint; fall through safely.
  }
  const countRows = await db.all<{ page_count: number }>('PRAGMA page_count;');
  const sizeRows = await db.all<{ page_size: number }>('PRAGMA page_size;');
  const pageCount = countRows.length > 0 ? Number(countRows[0].page_count) : 0;
  const pageSize = sizeRows.length > 0 ? Number(sizeRows[0].page_size) : 0;
  return pageCount * pageSize;
}
