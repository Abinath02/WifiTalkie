import type { SqlDatabase } from '../data';
import { createLogger, type Logger } from '../core/logger';

import { openExpoSqlDatabase } from './expoSql';

export const PREFS_DB_NAME = 'wifitalkie_prefs.db';

/**
 * Small non-secret settings of the app's screens (ADR-061), in their own database file: leaving a
 * team deletes the chat database, but not the answers to the first-time questions.
 */
export class PrefsStore {
  private readonly open: () => Promise<SqlDatabase>;
  private readonly logger: Logger;
  private db: Promise<SqlDatabase> | null = null;

  public constructor(open: () => Promise<SqlDatabase>, logger = createLogger('services/prefs')) {
    this.open = open;
    this.logger = logger;
  }

  private ready(): Promise<SqlDatabase> {
    if (this.db === null) {
      this.db = this.open().then(async (db) => {
        await db.exec(
          'CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
        );
        return db;
      });
      // A failed open is tried again on the next call.
      this.db.catch(() => {
        this.db = null;
      });
    }
    return this.db;
  }

  /** The value, null when there is none. Throws when the database cannot be read. */
  public async get(key: string): Promise<string | null> {
    const db = await this.ready();
    const rows = await db.all<{ value: string }>('SELECT value FROM prefs WHERE key = ?', [key]);
    return rows.length === 0 ? null : String(rows[0].value);
  }

  public async set(key: string, value: string | null): Promise<boolean> {
    try {
      const db = await this.ready();
      if (value === null) await db.run('DELETE FROM prefs WHERE key = ?', [key]);
      else {
        await db.run(
          'INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [key, value]
        );
      }
      return true;
    } catch (err) {
      this.logger.warn('prefs write failed', {
        key,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
}

export const prefsStore = new PrefsStore(() => openExpoSqlDatabase(PREFS_DB_NAME));
