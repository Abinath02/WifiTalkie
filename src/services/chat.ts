import { utf8ToBytes } from '../core/crypto';
import { MemberDirectory } from '../core/directory';
import type { Clock, IdentityService, MemberRoleValue } from '../core/identity';
import {
  ENTRY_MAX_PAYLOAD,
  ENTRY_MIN_PAYLOAD,
  EntryKind,
  LogWriter,
  type LogEntry,
  type TimelineKey,
} from '../core/log';
import { createLogger, type Logger } from '../core/logger';
import { bytesToHex, hexToBytes } from '../core/protocol';
import { SyncSession, entryToFrame, ingestLiveFrame, type SyncBudget } from '../core/sync';
import {
  SqliteDirectoryStorage,
  SqliteLogStore,
  SqliteMetaStorage,
  migrateDatabase,
  readConnectionPragmas,
  type SqlDatabase,
  type SqliteConnectionPragmas,
} from '../data';
import { systemClock } from './clock';
import { deleteExpoSqlDatabase, openExpoSqlDatabase } from './expoSql';
import { identityService as defaultIdentityService } from './identity';

export const DEFAULT_CHAT_DB_NAME = 'wifitalkie_chat.db';

export type OwnStreamStatus = 'NO_IDENTITY' | 'READY' | 'OWN_HEAD_UNKNOWN';

export type ChatErrorCode =
  | 'SCHEMA_TOO_NEW'
  | 'DB_ERROR'
  | 'NO_IDENTITY'
  | 'ROOM_UNKNOWN'
  | 'OWN_HEAD_UNKNOWN'
  | 'INVALID_TEXT'
  | 'SYNC_INCOMPLETE'
  | 'REVOKE_FAILED';

export interface ChatError {
  code: ChatErrorCode;
  message: string;
  detail?: string;
}

export type ChatResult<T> = { ok: true; value: T } | { ok: false; error: ChatError };

export interface PublicStreamSummary {
  roomId: number;
  authorPeerId: string;
  authorName: string | null;
  head: number;
  maxSeq: number;
  headHashPrefix: string;
}

export interface PublicTimelineMessage {
  roomId: number;
  authorPeerId: string;
  authorName: string | null;
  isSelf: boolean;
  seq: number;
  claimedAt: number;
  text: string;
  entryHashPrefix: string;
}

/** A verified team member, public cert fields only. */
export interface PublicMember {
  peerIdHex: string;
  /** 16 hex chars; matches the engine's floor `holderShortIdHex`. */
  shortIdHex: string;
  name: string;
  role: MemberRoleValue;
  isSelf: boolean;
}

export interface PublicTimelinePage {
  messages: PublicTimelineMessage[];
  nextCursor: TimelineKey | null;
}

export interface PublicChatState {
  initialized: boolean;
  schemaError: string | null;
  ownStreamStatus: OwnStreamStatus;
  rooms: number[];
  streams: PublicStreamSummary[];
  conflictCount: number;
  memberCount: number;
  revokedCount: number;
  selfPeerId: string | null;
  sqlitePragmas: SqliteConnectionPragmas | null;
}

/** Result of ingesting one live-pushed ENTRIES frame. */
export interface LiveIngestSummary {
  stored: number;
  conflicts: number;
  /** True when a gap or unknown author cert was found: run a full delta sync with that peer. */
  needsResync: boolean;
}

/** Listener for locally signed entries: `frame` is a ready ENTRIES frame (signed, public data). */
export type LocalAppendListener = (frame: Uint8Array, message: PublicTimelineMessage) => void;

export interface ChatServiceDeps {
  identityService: IdentityService;
  openDatabase: (name: string) => Promise<SqlDatabase>;
  deleteDatabase: (name: string) => Promise<void>;
  clock: Clock;
  dbName?: string;
  logger?: Logger;
}

function chatErr<T>(code: ChatErrorCode, message: string, detail?: string): ChatResult<T> {
  return {
    ok: false,
    error: detail !== undefined ? { code, message, detail } : { code, message },
  };
}

/**
 * Wires `IdentityService` + `SqliteLogStore` + `MemberDirectory` (`SqliteDirectoryStorage`)
 * + `LogWriter` behind a strictly public state API with own-stream equivocation protection.
 *
 * `LogWriter` (which holds the device signing key) stays strictly private inside `ChatService`,
 * is never exposed to Zustand or UI, and is cleared on `wipe()`.
 */
export class ChatService {
  private readonly identityService: IdentityService;
  private readonly openDatabase: (name: string) => Promise<SqlDatabase>;
  private readonly deleteDatabase: (name: string) => Promise<void>;
  private readonly clock: Clock;
  private readonly dbName: string;
  private readonly logger: Logger;

  private db: SqlDatabase | null = null;
  private opening: Promise<ChatResult<SqlDatabase>> | null = null;
  private logStore: SqliteLogStore | null = null;
  private dirStorage: SqliteDirectoryStorage | null = null;
  private metaStorage: SqliteMetaStorage | null = null;

  private directory: MemberDirectory | null = null;
  private writer: LogWriter | null = null;
  private selfPeerIdHex: string | null = null;
  private localRoomIds = new Set<number>();
  private schemaError: string | null = null;
  private readonly localAppendListeners = new Set<LocalAppendListener>();
  private readonly timelineListeners = new Set<() => void>();
  private readonly revocationListeners = new Set<() => void>();
  /** Revoked peerIds (hex) last announced to revocation listeners. */
  private announcedRevocations = new Set<string>();

  public constructor(deps: ChatServiceDeps) {
    this.identityService = deps.identityService;
    this.openDatabase = deps.openDatabase;
    this.deleteDatabase = deps.deleteDatabase;
    this.clock = deps.clock;
    this.dbName = deps.dbName ?? DEFAULT_CHAT_DB_NAME;
    this.logger = deps.logger ?? createLogger('services/chat');
  }

  private async ensureDbOpen(): Promise<ChatResult<SqlDatabase>> {
    if (this.schemaError !== null) {
      return chatErr('SCHEMA_TOO_NEW', this.schemaError);
    }
    if (this.db !== null) {
      return { ok: true, value: this.db };
    }
    // Concurrent first callers share one open: a second connection would fight the first for
    // the write lock ("database is locked") on every BEGIN IMMEDIATE.
    if (this.opening === null) {
      this.opening = this.openAndMigrate().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private async openAndMigrate(): Promise<ChatResult<SqlDatabase>> {
    const db = await this.openDatabase(this.dbName);
    const mig = await migrateDatabase(db);
    if (!mig.ok) {
      await db.close();
      const msg =
        mig.reason === 'SCHEMA_TOO_NEW'
          ? `Database schema v${mig.foundVersion} is newer than supported v${mig.maxSupportedVersion}`
          : `Corrupt database schema version: ${mig.foundVersion}`;
      this.schemaError = msg;
      return chatErr(mig.reason === 'SCHEMA_TOO_NEW' ? 'SCHEMA_TOO_NEW' : 'DB_ERROR', msg);
    }

    this.db = db;
    this.logStore = new SqliteLogStore(db);
    this.dirStorage = new SqliteDirectoryStorage(db);
    this.metaStorage = new SqliteMetaStorage(db);
    return { ok: true, value: db };
  }

  /**
   * Hot-path variant: once the identity context is hydrated (directory + writer + DB), reuse it
   * without re-reading SecureStore. Re-reading costs ~1 s per call on the A21s (several Keystore
   * reads + key derivations) and made live-push ingest queue up. The context is dropped by
   * markIdentityBornWithDb(), close(), wipe() and invalidateIdentityContext().
   */
  private async ensureIdentityContext(): Promise<ChatResult<boolean>> {
    if (
      this.db !== null &&
      this.directory !== null &&
      this.writer !== null &&
      this.selfPeerIdHex !== null
    ) {
      return { ok: true, value: true };
    }
    return this.syncIdentityContext();
  }

  /** Forces the next call to re-read identity (e.g. after room keys or team membership change). */
  public invalidateIdentityContext(): void {
    this.directory = null;
    this.writer = null;
    this.selfPeerIdHex = null;
  }

  private async syncIdentityContext(): Promise<ChatResult<boolean>> {
    const dbRes = await this.ensureDbOpen();
    if (!dbRes.ok) {
      return dbRes;
    }

    const pubRes = await this.identityService.getPublicState();
    if (!pubRes.ok || pubRes.value.status === 'none') {
      this.directory = null;
      this.writer = null;
      this.selfPeerIdHex = null;
      this.localRoomIds = new Set<number>();
      return { ok: true, value: false };
    }

    const rootPubRes = await this.identityService.getPinnedRootPub();
    const devRes = await this.identityService.ensureDeviceIdentity();
    if (!rootPubRes.ok || rootPubRes.value === null || !devRes.ok) {
      this.directory = null;
      this.writer = null;
      this.selfPeerIdHex = null;
      this.localRoomIds = new Set<number>();
      return { ok: true, value: false };
    }

    this.localRoomIds = new Set(pubRes.value.rooms.map((r) => r.roomId));
    this.selfPeerIdHex = bytesToHex(devRes.value.peerId);

    // Re-create directory if team changed or not yet hydrated.
    if (
      this.directory === null ||
      bytesToHex(this.directory.rootPublicKey) !== bytesToHex(rootPubRes.value)
    ) {
      const dir = new MemberDirectory(rootPubRes.value, { logger: this.logger });
      await this.dirStorage!.hydrateDirectory(dir);
      const ownCertRes = await this.identityService.getOwnCertBytes();
      if (ownCertRes.ok && ownCertRes.value !== null) {
        const added = dir.addCert(ownCertRes.value, this.clock.nowSec());
        if (added.ok && (added.status === 'ADDED' || added.status === 'REPLACED')) {
          await this.dirStorage!.persistFromDirectory(dir);
        }
      }
      this.directory = dir;
    }

    if (this.writer === null) {
      this.writer = new LogWriter(this.logStore!, devRes.value);
    }

    return { ok: true, value: true };
  }

  /**
   * Marks `meta.own_stream_ok = '1'` when the team identity and DB are created together
   * (`createTeam` or `acceptWelcome`).
   */
  public async markIdentityBornWithDb(): Promise<ChatResult<PublicChatState>> {
    const dbRes = await this.ensureDbOpen();
    if (!dbRes.ok) {
      return dbRes;
    }
    await this.metaStorage!.setOwnStreamOk(true);
    this.directory = null;
    this.writer = null;
    return this.getState();
  }

  /**
   * Explicitly overrides `OWN_HEAD_UNKNOWN` so the device may append locally without first
   * completing a sync session. Warning: if peers hold older entries from this device,
   * restarting at seq 1 will cause equivocation.
   */
  public async overrideOwnStreamUnknown(): Promise<ChatResult<PublicChatState>> {
    const dbRes = await this.ensureDbOpen();
    if (!dbRes.ok) {
      return dbRes;
    }
    await this.metaStorage!.setOwnStreamOk(true);
    this.logger.warn('User explicitly overrode OWN_HEAD_UNKNOWN');
    return this.getState();
  }

  /**
   * Creates a `SyncSession` wired to this service's SQLite log store and directory.
   */
  public async createSyncSession(
    budget?: Partial<SyncBudget>,
    maxFrameSize?: number
  ): Promise<ChatResult<SyncSession>> {
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (!ctx.value || this.directory === null || this.logStore === null) {
      return chatErr('NO_IDENTITY', 'Join or create a team before syncing');
    }

    const session = new SyncSession({
      localRooms: this.localRoomIds,
      directory: this.directory,
      store: this.logStore,
      clock: this.clock,
      budget,
      logger: this.logger,
      ...(maxFrameSize !== undefined ? { maxFrameSize } : {}),
    });
    return { ok: true, value: session };
  }

  /** Subscribes to locally signed chat entries (used by link live push). */
  public subscribeLocalAppends(listener: LocalAppendListener): () => void {
    this.localAppendListeners.add(listener);
    return () => {
      this.localAppendListeners.delete(listener);
    };
  }

  /** Subscribes to "timeline may have changed" notifications (local send, live push, sync). */
  public subscribeTimeline(listener: () => void): () => void {
    this.timelineListeners.add(listener);
    return () => {
      this.timelineListeners.delete(listener);
    };
  }

  public notifyTimelineChanged(): void {
    for (const listener of this.timelineListeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /**
   * Ingests one live-pushed ENTRIES frame through the same LogIngestor validation path as sync.
   * Never throws on untrusted bytes.
   */
  public async ingestLiveEntriesFrame(frame: Uint8Array): Promise<ChatResult<LiveIngestSummary>> {
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (!ctx.value || this.directory === null || this.logStore === null) {
      return chatErr('NO_IDENTITY', 'Join or create a team before receiving messages');
    }
    let res;
    try {
      res = await ingestLiveFrame(frame, {
        localRooms: this.localRoomIds,
        directory: this.directory,
        store: this.logStore,
        logger: this.logger,
      });
    } catch (err) {
      return chatErr('DB_ERROR', 'Live ingest failed', err instanceof Error ? err.name : 'unknown');
    }
    if (!res.ok) {
      return chatErr('INVALID_TEXT', 'Rejected live frame', res.reason);
    }
    // Timeline subscribers re-read the page themselves; no per-run getRange on this hot path.
    if (res.ingest.totalStored > 0) {
      this.notifyTimelineChanged();
    }
    return {
      ok: true,
      value: {
        stored: res.ingest.totalStored,
        conflicts: res.ingest.conflicts.length,
        needsResync: res.wantFrame !== null,
      },
    };
  }

  /**
   * Finalizes a completed `SyncSession`: persists any directory updates to SQLite and marks
   * `meta.own_stream_ok = '1'` because a full sync with a peer has completed.
   */
  public async completeSyncSession(session: SyncSession): Promise<ChatResult<PublicChatState>> {
    const dbRes = await this.ensureDbOpen();
    if (!dbRes.ok) {
      return dbRes;
    }
    if (session.phase !== 'COMPLETE') {
      return chatErr('SYNC_INCOMPLETE', `Sync session did not complete (phase: ${session.phase})`);
    }
    if (this.directory !== null && this.dirStorage !== null) {
      await this.dirStorage.persistFromDirectory(this.directory);
    }
    await this.metaStorage!.setOwnStreamOk(true);
    this.notifyTimelineChanged();
    this.announceNewRevocations();
    return this.getState();
  }

  private entryToPublicMessage(entry: LogEntry): PublicTimelineMessage {
    const authorHex = bytesToHex(entry.authorPeerId);
    const cert = this.directory?.getCert(entry.authorPeerId) ?? null;
    return {
      roomId: entry.roomId,
      authorPeerId: authorHex,
      authorName: cert?.name ?? null,
      isSelf: authorHex === this.selfPeerIdHex,
      seq: entry.seq,
      claimedAt: entry.claimedAt,
      text: entry.text,
      entryHashPrefix: bytesToHex(entry.entryHash).slice(0, 16),
    };
  }

  /**
   * Signs and persists a chat message in `roomId`.
   * Fails with `OWN_HEAD_UNKNOWN` if identity exists but `meta.own_stream_ok` is missing.
   */
  public async sendText(roomId: number, text: string): Promise<ChatResult<PublicTimelineMessage>> {
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (!ctx.value || this.writer === null || this.metaStorage === null) {
      return chatErr('NO_IDENTITY', 'Create or join a team before sending messages');
    }
    if (!this.localRoomIds.has(roomId)) {
      return chatErr('ROOM_UNKNOWN', `Device does not hold a key for room ${roomId}`);
    }

    const ownOk = await this.metaStorage.isOwnStreamOk();
    if (!ownOk) {
      return chatErr(
        'OWN_HEAD_UNKNOWN',
        'The app was reinstalled, so your earlier messages are missing here. Connect to a teammate once, then send again.'
      );
    }

    const trimmed = text;
    if (trimmed.includes('\u0000')) {
      return chatErr('INVALID_TEXT', 'Message must not contain NUL characters');
    }
    let byteLen = 0;
    try {
      byteLen = utf8ToBytes(trimmed).byteLength;
    } catch {
      return chatErr('INVALID_TEXT', 'Message contains invalid Unicode');
    }
    if (byteLen < ENTRY_MIN_PAYLOAD || byteLen > ENTRY_MAX_PAYLOAD) {
      return chatErr(
        'INVALID_TEXT',
        `Message UTF-8 length must be ${ENTRY_MIN_PAYLOAD}..${ENTRY_MAX_PAYLOAD} bytes`
      );
    }

    const entry = await this.writer.appendLocal(
      roomId,
      EntryKind.CHAT_TEXT,
      trimmed,
      this.clock.nowSec()
    );
    const message = this.entryToPublicMessage(entry);
    if (this.localAppendListeners.size > 0) {
      const frame = entryToFrame(entry);
      for (const listener of this.localAppendListeners) {
        try {
          listener(frame, message);
        } catch {
          // Isolate subscriber errors
        }
      }
    }
    this.notifyTimelineChanged();
    return { ok: true, value: message };
  }

  /**
   * Fetches one keyset-paginated timeline page (newest first) for `roomId`.
   */
  public async timeline(
    roomId: number,
    cursor?: TimelineKey,
    limit = 50
  ): Promise<ChatResult<PublicTimelinePage>> {
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (this.logStore === null) {
      return chatErr('DB_ERROR', 'Chat database is not open');
    }

    const page = await this.logStore.timeline(roomId, {
      beforeKey: cursor,
      limit,
    });
    return {
      ok: true,
      value: {
        messages: page.entries.map((e) => this.entryToPublicMessage(e)),
        nextCursor: page.nextBeforeKey,
      },
    };
  }

  /**
   * Returns strictly public chat & persistence state (zero private seeds or room keys).
   */
  public async getState(): Promise<ChatResult<PublicChatState>> {
    const ctx = await this.syncIdentityContext();
    if (!ctx.ok) {
      return {
        ok: true,
        value: {
          initialized: false,
          schemaError: this.schemaError ?? ctx.error.message,
          ownStreamStatus: 'NO_IDENTITY',
          rooms: [],
          streams: [],
          conflictCount: 0,
          memberCount: 0,
          revokedCount: 0,
          selfPeerId: null,
          sqlitePragmas: null,
        },
      };
    }

    const hasIdentity = ctx.value;
    const ownStreamOk =
      hasIdentity && this.metaStorage !== null ? await this.metaStorage.isOwnStreamOk() : false;
    const ownStreamStatus: OwnStreamStatus = !hasIdentity
      ? 'NO_IDENTITY'
      : ownStreamOk
        ? 'READY'
        : 'OWN_HEAD_UNKNOWN';

    const rawStreams = this.logStore !== null ? await this.logStore.getStreams() : [];
    const conflicts = this.logStore !== null ? await this.logStore.conflicts() : [];
    const dirSummary = this.directory?.summary() ?? { certs: [], revocations: [] };

    const streams: PublicStreamSummary[] = rawStreams.map((s) => {
      const cert = this.directory?.getCert(s.author) ?? null;
      return {
        roomId: s.roomId,
        authorPeerId: bytesToHex(s.author),
        authorName: cert?.name ?? null,
        head: s.head,
        maxSeq: s.maxSeq,
        headHashPrefix: bytesToHex(s.headHash).slice(0, 16),
      };
    });

    const rooms = Array.from(this.localRoomIds).sort((a, b) => a - b);
    const sqlitePragmas = this.db !== null ? await readConnectionPragmas(this.db) : null;

    return {
      ok: true,
      value: {
        initialized: true,
        schemaError: this.schemaError,
        ownStreamStatus,
        rooms,
        streams,
        conflictCount: conflicts.length,
        memberCount: dirSummary.certs.length,
        revokedCount: dirSummary.revocations.length,
        selfPeerId: this.selfPeerIdHex,
        sqlitePragmas,
      },
    };
  }

  /**
   * Adds a member cert learned outside chat sync (link handshake, or a welcome this admin just
   * issued). The directory verifies it against the pinned team root; untrusted bytes are safe.
   * Persists and notifies timeline listeners (roster refresh) when it is new or newer.
   * Resolves true if the directory changed.
   */
  public async addMemberCert(certBytes: Uint8Array): Promise<ChatResult<boolean>> {
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (!ctx.value || this.directory === null || this.dirStorage === null) {
      return { ok: true, value: false };
    }
    const res = this.directory.addCert(certBytes, this.clock.nowSec());
    if (!res.ok) {
      this.logger.warn('Member cert rejected', { reason: res.reason });
      return { ok: true, value: false };
    }
    if (res.status !== 'ADDED' && res.status !== 'REPLACED') {
      return { ok: true, value: false };
    }
    await this.dirStorage.persistFromDirectory(this.directory);
    this.notifyTimelineChanged();
    return { ok: true, value: true };
  }

  /**
   * Admin-only (ADR-035): revokes a team member. The signed revocation is stored in the
   * directory (which drops the member's cert), persisted, and announced so LinkSync can close
   * the member's links and push the revocation to every connected peer.
   */
  public async revokeMember(peerIdHex: string): Promise<ChatResult<boolean>> {
    if (!/^[0-9a-f]{64}$/i.test(peerIdHex)) {
      return chatErr('INVALID_TEXT', 'peerId must be 64 hex chars');
    }
    const ctx = await this.ensureIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    if (!ctx.value || this.directory === null || this.dirStorage === null) {
      return chatErr('NO_IDENTITY', 'Join or create a team first');
    }
    const revRes = await this.identityService.revokeMember(hexToBytes(peerIdHex));
    if (!revRes.ok) {
      return chatErr('REVOKE_FAILED', revRes.error.message, revRes.error.code);
    }
    const added = this.directory.addRevocation(revRes.value);
    if (!added.ok) {
      return chatErr('REVOKE_FAILED', 'Revocation was rejected by the directory', added.reason);
    }
    await this.dirStorage.persistFromDirectory(this.directory);
    this.notifyTimelineChanged();
    this.announceNewRevocations();
    return { ok: true, value: added.status !== 'DUPLICATE' };
  }

  /** Cert bytes of every verified, non-revoked member (self included; public data). */
  public async getMemberCertBytes(): Promise<Uint8Array[]> {
    const ctx = await this.ensureIdentityContext();
    const dir = this.directory;
    if (!ctx.ok || !ctx.value || dir === null) {
      return [];
    }
    const out: Uint8Array[] = [];
    for (const cert of dir.listMembers()) {
      const raw = dir.getCertBytes(cert.peerId);
      if (raw !== null) {
        out.push(raw);
      }
    }
    return out;
  }
  /** Every verified revocation record held locally (public bytes). */
  public async getRevocationBytes(): Promise<Uint8Array[]> {
    const ctx = await this.ensureIdentityContext();
    const dir = this.directory;
    if (!ctx.ok || !ctx.value || dir === null) {
      return [];
    }
    const out: Uint8Array[] = [];
    for (const rec of dir.summary().revocations) {
      const raw = dir.getRevocationBytes(rec.revokedPeerId);
      if (raw !== null) {
        out.push(raw);
      }
    }
    return out;
  }

  /** Fires when this device learns a revocation it had not announced yet (local or via sync). */
  public subscribeRevocations(listener: () => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private announceNewRevocations(): void {
    if (this.directory === null) {
      return;
    }
    let changed = false;
    for (const rec of this.directory.summary().revocations) {
      const hex = bytesToHex(rec.revokedPeerId);
      if (!this.announcedRevocations.has(hex)) {
        this.announcedRevocations.add(hex);
        changed = true;
      }
    }
    if (!changed) {
      return;
    }
    for (const listener of this.revocationListeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /**
   * Verified, non-revoked team members (public cert fields only), sorted by peerId. Used to
   * name a floor holder: its engine short id is the cert's `senderShortId`. `cached` skips the
   * slow key store reads when the identity is already loaded (called on every new message).
   */
  public async getMembers(opts?: { cached?: boolean }): Promise<ChatResult<PublicMember[]>> {
    const ctx =
      opts?.cached === true ? await this.ensureIdentityContext() : await this.syncIdentityContext();
    if (!ctx.ok) {
      return ctx;
    }
    const members = (this.directory?.listMembers() ?? []).map((cert) => ({
      peerIdHex: bytesToHex(cert.peerId),
      shortIdHex: bytesToHex(cert.senderShortId),
      name: cert.name,
      role: cert.role,
      isSelf: this.selfPeerIdHex !== null && bytesToHex(cert.peerId) === this.selfPeerIdHex,
    }));
    return { ok: true, value: members };
  }

  /**
   * Closes the SQLite database without deleting data (used in tests / shutdown).
   */
  public async close(): Promise<void> {
    this.writer = null;
    this.directory = null;
    this.logStore = null;
    this.dirStorage = null;
    this.metaStorage = null;
    this.selfPeerIdHex = null;
    this.localRoomIds = new Set<number>();
    if (this.db !== null) {
      const handle = this.db;
      this.db = null;
      await handle.close();
    }
  }

  /**
   * Wipes both IdentityService (SecureStore keys) AND closes + deletes the SQLite DB file.
   */
  public async wipe(): Promise<void> {
    await this.close();
    this.schemaError = null;
    await this.deleteDatabase(this.dbName);
    await this.identityService.wipe();
    this.logger.info('Wiped identity keys and deleted chat database', { dbName: this.dbName });
  }
}

/**
 * Default singleton ChatService wired to `identityService` and `expo-sqlite`.
 */
export const chatService = new ChatService({
  identityService: defaultIdentityService,
  openDatabase: openExpoSqlDatabase,
  deleteDatabase: deleteExpoSqlDatabase,
  clock: systemClock,
  dbName: DEFAULT_CHAT_DB_NAME,
});
