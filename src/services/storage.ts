import { parseFileText } from '../core/files';
import { createLogger, type Logger } from '../core/logger';

/**
 * Clean-up of stored photos and files (ADR-068).
 *
 * Files from teammates are deleted after the chosen time; whoever sent one still has it, so a tap
 * brings it back. Files this phone sent are never deleted by the clock: they may be the only copy.
 */
export const KEEP_DAYS_CHOICES = [7, 30, 90, 0] as const;
/** Days to keep files from teammates; 0 = always. */
export type KeepDays = (typeof KEEP_DAYS_CHOICES)[number];
export const KEEP_DAYS_DEFAULT: KeepDays = 90;
export const KEEP_DAYS_KEY = 'files.keepDays';
/** Files of messages up to this time (Unix ms) wait for a tap: the user deleted everything then. */
export const CLEARED_AT_KEY = 'files.clearedAtMs';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNFINISHED_MS = DAY_MS;
const CLEAN_EVERY_MS = 6 * 60 * 60 * 1000;
const PAGE = 200;

export interface StoredFile {
  hash: string;
  size: number;
  /** When it came to this phone (Unix ms). */
  atMs: number;
  /** False for a download that is not finished. */
  complete: boolean;
}

export interface StoredMessage {
  isSelf: boolean;
  text: string;
}

export interface FileStorageDeps<Cursor = unknown> {
  /** Null when the store cannot be read. */
  list: () => Promise<StoredFile[] | null>;
  remove: (hash: string) => Promise<boolean>;
  clear: () => Promise<number>;
  /** Stops transfers of these files (all when omitted) and drops them from the screens. */
  forget: (hashes?: readonly string[]) => void;
  /** True while a file is being downloaded or waits for a teammate. */
  isActive: (hash: string) => boolean;
  roomIds: () => Promise<number[]>;
  /** One page of a channel's messages, newest first. Null when it cannot be read. */
  page: (
    roomId: number,
    cursor: Cursor | null,
    limit: number
  ) => Promise<{ messages: StoredMessage[]; next: Cursor | null } | null>;
  prefs: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string | null) => Promise<boolean>;
  };
  nowMs: () => number;
  logger?: Logger;
}

export interface StorageUsage {
  files: number;
  bytes: number;
}

export class FileStorage<Cursor = unknown> {
  private readonly deps: FileStorageDeps<Cursor>;
  private readonly logger: Logger;
  private settings: Promise<{ keepDays: KeepDays; clearedAtMs: number }> | null = null;
  private cleaning: Promise<number> | null = null;
  private lastCleanMs: number | null = null;

  public constructor(deps: FileStorageDeps<Cursor>) {
    this.deps = deps;
    this.logger = deps.logger ?? createLogger('services/storage');
  }

  /** Throws when the settings cannot be read; the next call tries again. */
  private load(): Promise<{ keepDays: KeepDays; clearedAtMs: number }> {
    if (this.settings === null) {
      this.settings = (async () => {
        const keep = await this.deps.prefs.get(KEEP_DAYS_KEY);
        const cleared = Number((await this.deps.prefs.get(CLEARED_AT_KEY)) ?? 0);
        return {
          keepDays: KEEP_DAYS_CHOICES.find((d) => String(d) === keep) ?? KEEP_DAYS_DEFAULT,
          clearedAtMs: Number.isFinite(cleared) ? cleared : 0,
        };
      })();
      this.settings.catch(() => {
        this.settings = null;
      });
    }
    return this.settings;
  }

  public async keepDays(): Promise<KeepDays> {
    return (await this.load()).keepDays;
  }

  /** Saves the choice and cleans up at once. False when it could not be saved. */
  public async setKeepDays(days: KeepDays): Promise<boolean> {
    if (!(await this.deps.prefs.set(KEEP_DAYS_KEY, String(days)))) return false;
    this.settings = null;
    // A clean-up that runs now still uses the old choice.
    await this.cleaning?.catch(() => 0);
    await this.clean();
    return true;
  }

  /** Whether the file of a message may be fetched without a tap. */
  public async mayAutoDownload(claimedAtSec: number): Promise<boolean> {
    try {
      const { keepDays, clearedAtMs } = await this.load();
      const at = claimedAtSec * 1000;
      return at > clearedAtMs && (keepDays === 0 || at > this.deps.nowMs() - keepDays * DAY_MS);
    } catch {
      // Unknown settings: a tap still works.
      return false;
    }
  }

  public async usage(): Promise<StorageUsage | null> {
    const files = await this.deps.list();
    if (files === null) return null;
    return {
      files: files.filter((f) => f.complete).length,
      bytes: files.reduce((sum, f) => sum + f.size, 0),
    };
  }

  /** Cleans up when the last time was more than a few hours ago. */
  public async cleanIfDue(): Promise<void> {
    const now = this.deps.nowMs();
    if (this.lastCleanMs !== null && Math.abs(now - this.lastCleanMs) < CLEAN_EVERY_MS) return;
    this.lastCleanMs = now;
    await this.clean();
  }

  /** Deletes what is over its time. Resolves to the number of files deleted. Never throws. */
  public clean(): Promise<number> {
    this.cleaning ??= this.cleanNow()
      .catch((err: unknown) => {
        this.logger.warn('clean-up failed', { type: err instanceof Error ? err.name : 'unknown' });
        return 0;
      })
      .finally(() => {
        this.cleaning = null;
      });
    return this.cleaning;
  }

  private async cleanNow(): Promise<number> {
    const { keepDays } = await this.load();
    const files = await this.deps.list();
    if (files === null) return 0;
    const now = this.deps.nowMs();
    const gone = files
      .filter((f) => !f.complete && f.atMs < now - UNFINISHED_MS && !this.deps.isActive(f.hash))
      .map((f) => f.hash);
    if (keepDays > 0) {
      const old = files.filter((f) => f.complete && f.atMs < now - keepDays * DAY_MS);
      if (old.length > 0) gone.push(...(await this.onlyFromTeammates(old.map((f) => f.hash))));
    }
    let deleted = 0;
    for (const hash of gone) {
      if (!(await this.deps.remove(hash))) continue;
      this.deps.forget([hash]);
      deleted += 1;
    }
    if (deleted > 0) this.logger.info('old files deleted', { count: deleted });
    return deleted;
  }

  /**
   * The hashes that a teammate's message names and no message of this phone does. A file that no
   * readable message names stays: nobody could bring it back.
   */
  private async onlyFromTeammates(hashes: readonly string[]): Promise<string[]> {
    const wanted = new Set(hashes);
    const theirs = new Set<string>();
    for (const roomId of await this.deps.roomIds()) {
      let cursor: Cursor | null = null;
      do {
        const page: { messages: StoredMessage[]; next: Cursor | null } | null =
          await this.deps.page(roomId, cursor, PAGE);
        if (page === null) return [];
        for (const m of page.messages) {
          const hash = parseFileText(m.text)?.ref.hash;
          if (hash === undefined || !wanted.has(hash)) continue;
          if (m.isSelf) wanted.delete(hash);
          else theirs.add(hash);
        }
        cursor = page.messages.length === 0 ? null : page.next;
      } while (cursor !== null);
    }
    return [...theirs].filter((h) => wanted.has(h));
  }

  /**
   * Deletes every photo and file on this phone, sent ones too. They do not come back by
   * themselves. False when that could not be noted down; then nothing is deleted.
   */
  public async deleteAll(): Promise<boolean> {
    if (!(await this.deps.prefs.set(CLEARED_AT_KEY, String(this.deps.nowMs())))) return false;
    this.settings = null;
    this.deps.forget();
    await this.deps.clear();
    return true;
  }

  /** The phone leaves its team: its files go too, and the next team starts fresh. */
  public async wipeForNewTeam(): Promise<void> {
    this.deps.forget();
    await this.deps.clear();
    await this.deps.prefs.set(CLEARED_AT_KEY, null);
    this.settings = null;
  }
}
