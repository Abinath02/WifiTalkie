import type { SqlDatabase } from './sql';

export const META_KEYS = {
  OWN_STREAM_OK: 'own_stream_ok',
} as const;

interface MetaRow extends Record<string, unknown> {
  value: string;
}

/**
 * Non-secret metadata store backed by SQLite `meta` table.
 */
export class SqliteMetaStorage {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public async get(key: string): Promise<string | null> {
    const rows = await this.db.all<MetaRow>('SELECT value FROM meta WHERE key = ?', [key]);
    if (rows.length === 0) {
      return null;
    }
    return String(rows[0].value);
  }

  public async set(key: string, value: string): Promise<void> {
    await this.db.run(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value]
    );
  }

  public async delete(key: string): Promise<void> {
    await this.db.run('DELETE FROM meta WHERE key = ?', [key]);
  }

  public async isOwnStreamOk(): Promise<boolean> {
    return (await this.get(META_KEYS.OWN_STREAM_OK)) === '1';
  }

  public async setOwnStreamOk(ok: boolean): Promise<void> {
    if (ok) {
      await this.set(META_KEYS.OWN_STREAM_OK, '1');
    } else {
      await this.delete(META_KEYS.OWN_STREAM_OK);
    }
  }
}
