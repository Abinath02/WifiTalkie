import { createLogger, type Logger } from '../core/logger';
import { bytesToHex } from '../core/protocol';
import type { SyncEvent, SyncSession } from '../core/sync';
import type { ChatResult, LiveIngestSummary, LocalAppendListener } from './chat';
import type { EngineNetActionResult } from './engine';
import {
  LINK_MAX_MESSAGE_BYTES,
  LinkChannel,
  type LinkChannelListener,
  type LinkChannelValue,
  type LinkLifecycleEvent,
} from './link';

/**
 * SYNC channel body = syncId (u32 BE) + one SyncSession frame.
 * Frames are capped so tag (1) + syncId (4) + frame fit the 65,535 B native app cap.
 */
export const LINK_SYNC_ID_BYTES = 4;
export const LINK_SYNC_MAX_FRAME = LINK_MAX_MESSAGE_BYTES - LINK_SYNC_ID_BYTES; // 65,530

/** CTRL channel ops (first body byte). */
export const CtrlOp = {
  PING: 0x01,
  PONG: 0x02,
  ACK: 0x03,
  RESYNC_REQ: 0x04,
  FIRE: 0x05,
} as const;

export const LIVE_ACK_KEY_BYTES = 16;
export const SEND_RETRY_LIMIT = 50;
export const SEND_RETRY_DELAY_MS = 20;
export const PING_TIMEOUT_MS = 1_000;
export const FIRE_DEFAULT_LEAD_MS = 1_500;
export const FIRE_DEFAULT_HOLD_MS = 1_000;
export const FIRE_MAX_DELAY_MS = 10_000;
export const FIRE_MAX_HOLD_MS = 5_000;
const LATENCY_WINDOW = 200;

/** Narrow view of LinkService that LinkSyncService needs (easy to fake in tests). */
export interface LinkSyncTransport {
  subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void;
  subscribeLifecycle(listener: (event: LinkLifecycleEvent) => void): () => void;
  sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult>;
  getEstablishedLinks(): { linkId: string; peerIdHex: string; role: 'initiator' | 'responder' }[];
  /** Verified cert bytes of an authenticated peer (from the link handshake), if known. */
  getPeerCertBytes?(peerIdHex: string): Uint8Array | null;
  /** Applies team revocations: revoked peers fail the handshake and lose open links. */
  applyRevocations?(revocations: readonly Uint8Array[]): Promise<number>;
}

/** Narrow view of ChatService that LinkSyncService needs. */
export interface LinkSyncChat {
  createSyncSession(budget?: undefined, maxFrameSize?: number): Promise<ChatResult<SyncSession>>;
  completeSyncSession(session: SyncSession): Promise<ChatResult<unknown>>;
  ingestLiveEntriesFrame(frame: Uint8Array): Promise<ChatResult<LiveIngestSummary>>;
  subscribeLocalAppends(listener: LocalAppendListener): () => void;
  /** Stores a peer's member cert so the roster can name it even before it sends chat. */
  addMemberCert?(certBytes: Uint8Array): Promise<ChatResult<boolean>>;
  /** Every verified revocation record held locally. */
  getRevocationBytes?(): Promise<Uint8Array[]>;
  /** Fires when a new revocation is learned (issued here or received by sync). */
  subscribeRevocations?(listener: () => void): () => void;
}

/** DEV push-to-talk hooks used by fire-at-T. */
export interface LinkSyncPtt {
  down(): Promise<EngineNetActionResult>;
  up(): Promise<EngineNetActionResult>;
}

export interface LinkSyncDeps {
  link: LinkSyncTransport;
  chat: LinkSyncChat;
  ptt?: LinkSyncPtt;
  nowMs: () => number;
  schedule?: (fn: () => void, delayMs: number) => () => void;
  logger?: Logger;
}

export interface LatencyStats {
  count: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface PublicSyncRun {
  syncId: number;
  outcome: 'RUNNING' | 'COMPLETE' | 'ABORTED' | 'SEND_FAILED' | 'SUPERSEDED' | 'LINK_CLOSED';
  reason: string | null;
  startedMs: number;
  durationMs: number | null;
  entriesStored: number;
  framesTx: number;
  framesRx: number;
  bytesTx: number;
  bytesRx: number;
}

export interface PublicLinkSyncInfo {
  linkId: string;
  shortPeerIdHex: string;
  role: 'initiator' | 'responder';
  syncRunsStarted: number;
  current: PublicSyncRun | null;
  lastFinished: PublicSyncRun | null;
  liveTx: number;
  liveRx: number;
  liveStored: number;
  liveRejected: number;
  liveSendFailures: number;
  /** Sender side: time from local append to peer's ACK (one round trip incl. peer ingest). */
  ackRtt: LatencyStats;
  /** Receiver side: time spent in ingest (verify + SQLite) per live frame. */
  ingestMs: LatencyStats;
  pingRtt: LatencyStats;
}

export interface PublicFireResult {
  linkId: string;
  role: 'leader' | 'follower';
  rttMs: number | null;
  plannedDelayMs: number;
  scheduledAtMs: number;
  firedAtMs: number | null;
  /** Fire time minus scheduled time on this phone (timer lateness). */
  lateMs: number | null;
  downResult: string | null;
  upResult: string | null;
}

export interface PublicLinkSyncState {
  links: PublicLinkSyncInfo[];
  totalSyncsCompleted: number;
  totalLiveTx: number;
  totalLiveRx: number;
  lastFire: PublicFireResult | null;
  lastError: string | null;
}

interface LinkSyncEntry {
  linkId: string;
  peerIdHex: string;
  role: 'initiator' | 'responder';
  syncId: number;
  session: SyncSession | null;
  run: PublicSyncRun | null;
  lastFinished: PublicSyncRun | null;
  syncRunsStarted: number;
  inbound: Promise<void>;
  outbound: Promise<void>;
  closed: boolean;
  liveTx: number;
  liveRx: number;
  liveStored: number;
  liveRejected: number;
  liveSendFailures: number;
  pendingAcks: Map<string, number>;
  ackRtt: number[];
  ingestMs: number[];
  pingRtt: number[];
  pendingPings: Map<number, { sentMs: number; resolve: (rtt: number | null) => void }>;
  nextPingNonce: number;
}

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n >>> 0, false);
  return out;
}

function readU32be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function pushSample(list: number[], value: number): void {
  list.push(value);
  if (list.length > LATENCY_WINDOW) {
    list.shift();
  }
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function summarizeLatency(samples: readonly number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: samples.length,
    lastMs: samples[samples.length - 1],
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1],
  };
}

function defaultSchedule(fn: () => void, delayMs: number): () => void {
  const handle = setTimeout(fn, delayMs);
  return () => clearTimeout(handle);
}

/**
 * Runs chat sync over authenticated TCP links (ADR-026):
 * - On every ESTABLISHED link, the link initiator starts a delta SyncSession (offline catch-up).
 * - Locally signed entries are live-pushed to every ESTABLISHED link (LIVE channel); the receiver
 *   ingests through the normal LogIngestor path, ACKs (latency), and asks for a resync on gaps.
 * - DEV fire-at-T: measures RTT with CTRL pings, then makes both phones press PTT at the same time.
 *
 * No secrets pass through here: SyncSession frames and log entries are signed public data,
 * and the link's SecureChannel (native) encrypts them on the wire.
 */
export class LinkSyncService {
  private readonly link: LinkSyncTransport;
  private readonly chat: LinkSyncChat;
  private readonly ptt: LinkSyncPtt | null;
  private readonly nowMs: () => number;
  private readonly schedule: (fn: () => void, delayMs: number) => () => void;
  private readonly logger: Logger;

  private readonly entries = new Map<string, LinkSyncEntry>();
  private readonly listeners = new Set<(state: PublicLinkSyncState) => void>();
  private readonly unsubs: (() => void)[] = [];
  private totalSyncsCompleted = 0;
  private lastFire: PublicFireResult | null = null;
  private lastError: string | null = null;
  private started = false;

  public constructor(deps: LinkSyncDeps) {
    this.link = deps.link;
    this.chat = deps.chat;
    this.ptt = deps.ptt ?? null;
    this.nowMs = deps.nowMs;
    this.schedule = deps.schedule ?? defaultSchedule;
    this.logger = deps.logger ?? createLogger('services/linkSync');
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.unsubs.push(this.link.subscribeLifecycle((e) => this.onLifecycle(e)));
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.SYNC, (id, body) => this.onSyncMessage(id, body))
    );
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.LIVE, (id, body) => this.onLiveMessage(id, body))
    );
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.CTRL, (id, body) => this.onCtrlMessage(id, body))
    );
    this.unsubs.push(this.chat.subscribeLocalAppends((frame) => this.onLocalAppend(frame)));
    if (this.chat.subscribeRevocations) {
      this.unsubs.push(this.chat.subscribeRevocations(() => void this.onRevocationsChanged()));
    }
    // Persisted revocations from earlier runs must reach the link layer too.
    void this.onRevocationsChanged(false);
    // Links that were already up before start().
    for (const l of this.link.getEstablishedLinks()) {
      this.onLifecycle({
        type: 'established',
        linkId: l.linkId,
        peerIdHex: l.peerIdHex,
        role: l.role,
      });
    }
  }

  public stop(): void {
    for (const u of this.unsubs.splice(0)) {
      u();
    }
    for (const e of this.entries.values()) {
      this.closeEntry(e, 'STOPPED');
    }
    this.entries.clear();
    this.started = false;
    this.emit();
  }

  public subscribe(listener: (state: PublicLinkSyncState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getPublicState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getPublicState(): PublicLinkSyncState {
    let totalLiveTx = 0;
    let totalLiveRx = 0;
    const links: PublicLinkSyncInfo[] = [];
    for (const e of this.entries.values()) {
      totalLiveTx += e.liveTx;
      totalLiveRx += e.liveRx;
      links.push({
        linkId: e.linkId,
        shortPeerIdHex: e.peerIdHex.slice(0, 16),
        role: e.role,
        syncRunsStarted: e.syncRunsStarted,
        current: e.run ? { ...e.run } : null,
        lastFinished: e.lastFinished ? { ...e.lastFinished } : null,
        liveTx: e.liveTx,
        liveRx: e.liveRx,
        liveStored: e.liveStored,
        liveRejected: e.liveRejected,
        liveSendFailures: e.liveSendFailures,
        ackRtt: summarizeLatency(e.ackRtt),
        ingestMs: summarizeLatency(e.ingestMs),
        pingRtt: summarizeLatency(e.pingRtt),
      });
    }
    return {
      links,
      totalSyncsCompleted: this.totalSyncsCompleted,
      totalLiveTx,
      totalLiveRx,
      lastFire: this.lastFire ? { ...this.lastFire } : null,
      lastError: this.lastError,
    };
  }

  /** Clears latency windows (ack / ingest / ping) on every link, on this phone only. */
  public resetLatencyStats(): void {
    for (const e of this.entries.values()) {
      e.ackRtt.length = 0;
      e.ingestMs.length = 0;
      e.pingRtt.length = 0;
    }
    this.emit();
  }

  /** Starts (or restarts) a delta sync on `linkId`. Only the link initiator drives syncIds. */
  public async requestSync(linkId: string): Promise<void> {
    const e = this.entries.get(linkId);
    if (!e || e.closed) {
      return;
    }
    if (e.role !== 'initiator') {
      await this.sendCtrl(e, new Uint8Array([CtrlOp.RESYNC_REQ]));
      return;
    }
    await this.runInbound(e, async () => {
      await this.beginSession(e, e.syncId + 1);
    });
  }

  /** Measures link RTT with one CTRL ping. Resolves null on timeout or send failure. */
  public async ping(linkId: string): Promise<number | null> {
    const e = this.entries.get(linkId);
    if (!e || e.closed) {
      return null;
    }
    const nonce = e.nextPingNonce;
    e.nextPingNonce = (e.nextPingNonce + 1) >>> 0;
    return new Promise<number | null>((resolve) => {
      let cancelTimeout: (() => void) | null = null;
      const done = (rtt: number | null): void => {
        if (e.pendingPings.delete(nonce)) {
          cancelTimeout?.();
          resolve(rtt);
        }
      };
      e.pendingPings.set(nonce, { sentMs: this.nowMs(), resolve: done });
      cancelTimeout = this.schedule(() => done(null), PING_TIMEOUT_MS);
      const body = concat(new Uint8Array([CtrlOp.PING]), u32be(nonce));
      void this.sendCtrl(e, body).then((ok) => {
        if (!ok) {
          done(null);
        }
      });
    });
  }

  /**
   * DEV contention trigger: measures RTT (median of `samples` pings), tells the peer to press PTT
   * in `leadMs - rtt/2`, and presses PTT locally in `leadMs`, so both presses land together.
   */
  public async fireAtT(
    linkId: string,
    leadMs = FIRE_DEFAULT_LEAD_MS,
    holdMs = FIRE_DEFAULT_HOLD_MS,
    samples = 5
  ): Promise<PublicFireResult | null> {
    const e = this.entries.get(linkId);
    if (!e || e.closed || !this.ptt) {
      this.lastError = !this.ptt ? 'PTT_UNAVAILABLE' : 'LINK_NOT_ESTABLISHED';
      this.emit();
      return null;
    }
    const rtts: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      const rtt = await this.ping(linkId);
      if (rtt !== null) {
        rtts.push(rtt);
      }
    }
    if (rtts.length === 0) {
      this.lastError = 'FIRE_NO_RTT';
      this.emit();
      return null;
    }
    const sorted = [...rtts].sort((a, b) => a - b);
    const rtt = sorted[Math.floor(sorted.length / 2)];
    const lead = Math.min(FIRE_MAX_DELAY_MS, Math.max(Math.ceil(rtt), Math.floor(leadMs)));
    const hold = Math.min(FIRE_MAX_HOLD_MS, Math.max(100, Math.floor(holdMs)));
    const peerDelay = Math.max(0, Math.round(lead - rtt / 2));
    const body = new Uint8Array(1 + 4 + 2);
    body[0] = CtrlOp.FIRE;
    new DataView(body.buffer).setUint32(1, peerDelay, false);
    new DataView(body.buffer).setUint16(5, hold, false);
    const sent = await this.sendCtrl(e, body);
    if (!sent) {
      this.lastError = 'FIRE_SEND_FAILED';
      this.emit();
      return null;
    }
    return this.scheduleFire(linkId, 'leader', rtt, lead, hold);
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * ADR-035: hands every known revocation to the link layer (closing links to revoked peers),
   * then, for a newly learned one, re-syncs every remaining link so it spreads at once.
   */
  private async onRevocationsChanged(spread = true): Promise<void> {
    if (!this.chat.getRevocationBytes || !this.link.applyRevocations) {
      return;
    }
    try {
      const revocations = await this.chat.getRevocationBytes();
      if (revocations.length === 0) {
        return;
      }
      await this.link.applyRevocations(revocations);
      if (!spread) {
        return;
      }
      for (const e of Array.from(this.entries.values())) {
        if (!e.closed) {
          await this.requestSync(e.linkId);
        }
      }
    } catch (err) {
      this.logger.warn('Applying revocations failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
  }

  /**
   * ADR-034: a member who never sent chat was unknown to the roster (its cert only lived in the
   * link layer's handshake directory). Persist the handshake-verified cert on every new link.
   */
  private rememberPeerCert(peerIdHex: string): void {
    const certBytes = this.link.getPeerCertBytes?.(peerIdHex) ?? null;
    if (certBytes === null || !this.chat.addMemberCert) {
      return;
    }
    void this.chat.addMemberCert(certBytes).catch(() => undefined);
  }

  private onLifecycle(event: LinkLifecycleEvent): void {
    if (event.type === 'closed') {
      const e = this.entries.get(event.linkId);
      if (e) {
        this.closeEntry(e, 'LINK_CLOSED');
        this.entries.delete(event.linkId);
        this.emit();
      }
      return;
    }
    if (this.entries.has(event.linkId)) {
      return;
    }
    this.rememberPeerCert(event.peerIdHex);
    const e: LinkSyncEntry = {
      linkId: event.linkId,
      peerIdHex: event.peerIdHex,
      role: event.role,
      syncId: 0,
      session: null,
      run: null,
      lastFinished: null,
      syncRunsStarted: 0,
      inbound: Promise.resolve(),
      outbound: Promise.resolve(),
      closed: false,
      liveTx: 0,
      liveRx: 0,
      liveStored: 0,
      liveRejected: 0,
      liveSendFailures: 0,
      pendingAcks: new Map(),
      ackRtt: [],
      ingestMs: [],
      pingRtt: [],
      pendingPings: new Map(),
      nextPingNonce: 1,
    };
    this.entries.set(event.linkId, e);
    this.emit();
    if (e.role === 'initiator') {
      void this.requestSync(e.linkId);
    }
  }

  private closeEntry(e: LinkSyncEntry, outcome: 'LINK_CLOSED' | 'STOPPED'): void {
    e.closed = true;
    if (e.run && e.run.outcome === 'RUNNING') {
      this.finishRun(e, 'LINK_CLOSED', outcome);
    }
    e.session = null;
    for (const p of Array.from(e.pendingPings.values())) {
      p.resolve(null);
    }
    e.pendingPings.clear();
    e.pendingAcks.clear();
  }

  /** Serializes all inbound processing per link (sync session order matters). */
  private runInbound(e: LinkSyncEntry, task: () => Promise<void>): Promise<void> {
    const next = e.inbound.then(task).catch((err: unknown) => {
      this.lastError = err instanceof Error ? `INTERNAL:${err.name}` : 'INTERNAL';
      this.logger.warn('linkSync inbound task failed', { reason: this.lastError });
      this.emit();
    });
    e.inbound = next;
    return next;
  }

  /** Serializes all outbound sends per link so frames keep their order on the wire. */
  private sendOrdered(
    e: LinkSyncEntry,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<boolean> {
    const result = e.outbound.then(() => this.sendWithRetry(e, channel, body));
    e.outbound = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async sendWithRetry(
    e: LinkSyncEntry,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<boolean> {
    for (let attempt = 0; attempt <= SEND_RETRY_LIMIT; attempt += 1) {
      if (e.closed) {
        return false;
      }
      const res = await this.link.sendChannelMessage(e.linkId, channel, body);
      if (res.ok) {
        return true;
      }
      if (res.reason !== 'WRITE_QUEUE_FULL') {
        this.lastError = `SEND:${res.reason}`;
        return false;
      }
      await new Promise<void>((resolve) => {
        this.schedule(resolve, SEND_RETRY_DELAY_MS);
      });
    }
    this.lastError = 'SEND:WRITE_QUEUE_FULL';
    return false;
  }

  private sendCtrl(e: LinkSyncEntry, body: Uint8Array): Promise<boolean> {
    return this.sendOrdered(e, LinkChannel.CTRL, body);
  }

  private async sendSyncFrames(
    e: LinkSyncEntry,
    syncId: number,
    frames: Uint8Array[]
  ): Promise<boolean> {
    const prefix = u32be(syncId);
    for (const frame of frames) {
      if (frame.byteLength > LINK_SYNC_MAX_FRAME) {
        this.abortRun(e, syncId, 'FRAME_TOO_LARGE_FOR_LINK');
        return false;
      }
      const ok = await this.sendOrdered(e, LinkChannel.SYNC, concat(prefix, frame));
      if (!ok) {
        this.abortRun(e, syncId, this.lastError ?? 'SEND_FAILED', 'SEND_FAILED');
        return false;
      }
      if (e.run && e.run.syncId === syncId) {
        e.run.framesTx += 1;
        e.run.bytesTx += frame.byteLength;
      }
    }
    return true;
  }

  /** Must run inside runInbound. Replaces any running session with a fresh one at `syncId`. */
  private async beginSession(e: LinkSyncEntry, syncId: number): Promise<boolean> {
    if (e.closed) {
      return false;
    }
    if (e.run && e.run.outcome === 'RUNNING') {
      this.finishRun(e, 'SUPERSEDED', null);
    }
    const created = await this.chat.createSyncSession(undefined, LINK_SYNC_MAX_FRAME);
    if (!created.ok) {
      this.lastError = `SYNC:${created.error.code}`;
      this.emit();
      return false;
    }
    e.syncId = syncId;
    e.session = created.value;
    e.syncRunsStarted += 1;
    e.run = {
      syncId,
      outcome: 'RUNNING',
      reason: null,
      startedMs: this.nowMs(),
      durationMs: null,
      entriesStored: 0,
      framesTx: 0,
      framesRx: 0,
      bytesTx: 0,
      bytesRx: 0,
    };
    this.emit();
    const out = await e.session.start();
    if (e.session.phase === 'ABORTED') {
      this.abortRun(e, syncId, e.session.abortedReason ?? 'START_FAILED');
      return false;
    }
    await this.sendSyncFrames(e, syncId, out);
    return true;
  }

  private onSyncMessage(linkId: string, body: Uint8Array): void {
    const e = this.entries.get(linkId);
    if (!e || e.closed || body.byteLength < LINK_SYNC_ID_BYTES) {
      return;
    }
    const syncId = readU32be(body, 0);
    const frame = body.slice(LINK_SYNC_ID_BYTES);
    void this.runInbound(e, async () => {
      if (e.closed || syncId === 0 || syncId < e.syncId) {
        return; // stale frame from a superseded run
      }
      if (syncId > e.syncId) {
        // Responders follow the initiator's syncId; an initiator ignores unknown higher ids.
        if (e.role === 'initiator') {
          return;
        }
        const ok = await this.beginSession(e, syncId);
        if (!ok) {
          return;
        }
      }
      const session = e.session;
      if (!session || e.run === null || e.run.outcome !== 'RUNNING') {
        return;
      }
      e.run.framesRx += 1;
      e.run.bytesRx += frame.byteLength;
      const res = await session.receive(frame);
      this.accountEvents(e, res.events);
      if (res.out.length > 0) {
        await this.sendSyncFrames(e, syncId, res.out);
      }
      await this.maybeFinishSession(e, session, syncId);
    });
  }

  private accountEvents(e: LinkSyncEntry, events: readonly SyncEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'ENTRIES_INGESTED' && e.run) {
        e.run.entriesStored += ev.storedCount;
      }
    }
  }

  private async maybeFinishSession(
    e: LinkSyncEntry,
    session: SyncSession,
    syncId: number
  ): Promise<void> {
    if (!e.run || e.run.syncId !== syncId || e.run.outcome !== 'RUNNING') {
      return;
    }
    if (session.phase === 'COMPLETE') {
      const done = await this.chat.completeSyncSession(session);
      if (!done.ok) {
        this.abortRun(e, syncId, `COMPLETE:${done.error.code}`);
        return;
      }
      this.totalSyncsCompleted += 1;
      this.finishRun(e, 'COMPLETE', null);
      return;
    }
    if (session.phase === 'ABORTED') {
      this.abortRun(e, syncId, session.abortedReason ?? 'ABORTED');
    }
  }

  private abortRun(
    e: LinkSyncEntry,
    syncId: number,
    reason: string,
    outcome: 'ABORTED' | 'SEND_FAILED' = 'ABORTED'
  ): void {
    if (e.run && e.run.syncId === syncId && e.run.outcome === 'RUNNING') {
      this.finishRun(e, outcome, reason);
      this.logger.warn('Link sync run ended early', { syncId, outcome, reason });
    }
  }

  private finishRun(
    e: LinkSyncEntry,
    outcome: Exclude<PublicSyncRun['outcome'], 'RUNNING'>,
    reason: string | null
  ): void {
    if (!e.run) {
      return;
    }
    e.run.outcome = outcome;
    e.run.reason = reason;
    e.run.durationMs = Math.max(0, this.nowMs() - e.run.startedMs);
    e.lastFinished = { ...e.run };
    e.run = null;
    e.session = null;
    this.emit();
  }

  private onLocalAppend(frame: Uint8Array): void {
    const keyBytes = this.frameKey(frame);
    const hashKey = keyBytes ? bytesToHex(keyBytes) : null;
    for (const e of this.entries.values()) {
      if (e.closed) {
        continue;
      }
      if (frame.byteLength > LINK_MAX_MESSAGE_BYTES) {
        e.liveSendFailures += 1;
        continue;
      }
      const sentMs = this.nowMs();
      if (hashKey !== null) {
        e.pendingAcks.set(hashKey, sentMs);
        if (e.pendingAcks.size > LATENCY_WINDOW) {
          const oldest = e.pendingAcks.keys().next().value;
          if (oldest !== undefined) {
            e.pendingAcks.delete(oldest);
          }
        }
      }
      void this.sendOrdered(e, LinkChannel.LIVE, frame).then((ok) => {
        if (ok) {
          e.liveTx += 1;
        } else {
          e.liveSendFailures += 1;
          if (hashKey !== null) {
            e.pendingAcks.delete(hashKey);
          }
        }
        this.emit();
      });
    }
  }

  /**
   * ACK key for a single-entry live frame: the 16 bytes before the trailing `more` flag, i.e. the
   * tail of the entry's Ed25519 signature. Both phones compute it from the same bytes.
   */
  private frameKey(frame: Uint8Array): Uint8Array | null {
    if (frame.byteLength < 1 + LIVE_ACK_KEY_BYTES) {
      return null;
    }
    return frame.slice(frame.byteLength - 1 - LIVE_ACK_KEY_BYTES, frame.byteLength - 1);
  }

  private onLiveMessage(linkId: string, body: Uint8Array): void {
    const e = this.entries.get(linkId);
    if (!e || e.closed) {
      return;
    }
    e.liveRx += 1;
    const frame = body.slice();
    const key = this.frameKey(frame);
    void this.runInbound(e, async () => {
      const t0 = this.nowMs();
      const res = await this.chat.ingestLiveEntriesFrame(frame);
      pushSample(e.ingestMs, Math.max(0, this.nowMs() - t0));
      if (!res.ok) {
        e.liveRejected += 1;
        this.lastError = `LIVE:${res.error.code}${res.error.detail ? `:${res.error.detail}` : ''}`;
        this.emit();
        return;
      }
      e.liveStored += res.value.stored;
      if (key !== null && res.value.stored > 0) {
        void this.sendCtrl(e, concat(new Uint8Array([CtrlOp.ACK]), key));
      }
      this.emit();
      if (res.value.needsResync) {
        await this.requestSyncInline(e);
      }
    });
  }

  /** Like requestSync, but callable from inside runInbound (no re-queue deadlock). */
  private async requestSyncInline(e: LinkSyncEntry): Promise<void> {
    if (e.role === 'initiator') {
      await this.beginSession(e, e.syncId + 1);
    } else {
      await this.sendCtrl(e, new Uint8Array([CtrlOp.RESYNC_REQ]));
    }
  }

  private onCtrlMessage(linkId: string, body: Uint8Array): void {
    const e = this.entries.get(linkId);
    if (!e || e.closed || body.byteLength < 1) {
      return;
    }
    const op = body[0];
    switch (op) {
      case CtrlOp.PING: {
        if (body.byteLength !== 5) {
          return;
        }
        const pong = body.slice();
        pong[0] = CtrlOp.PONG;
        void this.sendCtrl(e, pong);
        return;
      }
      case CtrlOp.PONG: {
        if (body.byteLength !== 5) {
          return;
        }
        const nonce = readU32be(body, 1);
        const pending = e.pendingPings.get(nonce);
        if (pending) {
          const rtt = Math.max(0, this.nowMs() - pending.sentMs);
          pushSample(e.pingRtt, rtt);
          pending.resolve(rtt);
          this.emit();
        }
        return;
      }
      case CtrlOp.ACK: {
        if (body.byteLength !== 1 + LIVE_ACK_KEY_BYTES) {
          return;
        }
        const key = bytesToHex(body.subarray(1));
        const sentMs = e.pendingAcks.get(key);
        if (sentMs !== undefined) {
          e.pendingAcks.delete(key);
          pushSample(e.ackRtt, Math.max(0, this.nowMs() - sentMs));
          this.emit();
        }
        return;
      }
      case CtrlOp.RESYNC_REQ: {
        if (e.role === 'initiator') {
          void this.runInbound(e, async () => {
            await this.beginSession(e, e.syncId + 1);
          });
        }
        return;
      }
      case CtrlOp.FIRE: {
        if (body.byteLength !== 7 || !this.ptt) {
          return;
        }
        const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
        const delay = Math.min(FIRE_MAX_DELAY_MS, view.getUint32(1, false));
        const hold = Math.min(FIRE_MAX_HOLD_MS, Math.max(100, view.getUint16(5, false)));
        void this.scheduleFire(linkId, 'follower', null, delay, hold);
        return;
      }
      default:
        return;
    }
  }

  private scheduleFire(
    linkId: string,
    role: 'leader' | 'follower',
    rttMs: number | null,
    delayMs: number,
    holdMs: number
  ): Promise<PublicFireResult> {
    const ptt = this.ptt;
    const scheduledAtMs = this.nowMs() + delayMs;
    const result: PublicFireResult = {
      linkId,
      role,
      rttMs,
      plannedDelayMs: delayMs,
      scheduledAtMs,
      firedAtMs: null,
      lateMs: null,
      downResult: null,
      upResult: null,
    };
    this.lastFire = result;
    this.emit();
    return new Promise<PublicFireResult>((resolve) => {
      this.schedule(() => {
        const firedAtMs = this.nowMs();
        result.firedAtMs = firedAtMs;
        result.lateMs = firedAtMs - scheduledAtMs;
        void (
          ptt ? ptt.down() : Promise.resolve<EngineNetActionResult>({ ok: false, reason: 'NO_PTT' })
        ).then((down) => {
          result.downResult = down.ok ? 'ok' : down.reason;
          this.emit();
          this.schedule(() => {
            void (
              ptt
                ? ptt.up()
                : Promise.resolve<EngineNetActionResult>({ ok: false, reason: 'NO_PTT' })
            ).then((up) => {
              result.upResult = up.ok ? 'ok' : up.reason;
              this.emit();
              resolve({ ...result });
            });
          }, holdMs);
        });
      }, delayMs);
    });
  }

  private emit(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const snap = this.getPublicState();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
