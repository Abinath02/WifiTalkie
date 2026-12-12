/**
 * Live team positions over the GEO link channel (ADR-046).
 *
 * When the user turns sharing on, the latest fix goes to every directly linked teammate every
 * SEND_INTERVAL_MS (and to a new link at once). Received positions are kept in memory only, per
 * peer, and dropped after STALE_MS. Nothing is written to the chat log or to disk.
 */
import { decodeGeoMessage, encodeGeoMessage, type GeoPosition } from '../core/geo';
import { createLogger, type Logger } from '../core/logger';
import type { FileTransferTransport } from './fileTransfer';
import { LinkChannel, type LinkLifecycleEvent } from './link';

export const GEO_SEND_INTERVAL_MS = 15_000;
/** A teammate's position is hidden once it is this old (by our clock, when received). */
export const GEO_STALE_MS = 5 * 60_000;

export interface TeamPosition extends GeoPosition {
  peerIdHex: string;
  /** Our clock when it arrived. */
  receivedMs: number;
}

export type GeoTransport = FileTransferTransport;

export interface GeoShareDeps {
  link: GeoTransport;
  nowMs?: () => number;
  logger?: Logger;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export class GeoShareService {
  private readonly link: GeoTransport;
  private readonly nowMs: () => number;
  private readonly logger: Logger;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly positions = new Map<string, TeamPosition>();
  private readonly listeners = new Set<(positions: TeamPosition[]) => void>();
  private readonly unsubs: (() => void)[] = [];
  private own: GeoPosition | null = null;
  private sharing = false;
  private timer: unknown = null;

  public constructor(deps: GeoShareDeps) {
    this.link = deps.link;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.logger = deps.logger ?? createLogger('services/geoShare');
    this.setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  }

  public start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.GEO, (_linkId, body, peerIdHex) => {
        this.onMessage(body, peerIdHex);
      })
    );
    this.unsubs.push(this.link.subscribeLifecycle((e) => this.onLifecycle(e)));
    this.timer = this.setIntervalFn(() => this.tick(), GEO_SEND_INTERVAL_MS);
  }

  public stop(): void {
    for (const u of this.unsubs.splice(0)) u();
    if (this.timer !== null) this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  public subscribe(listener: (positions: TeamPosition[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Fresh positions, newest first. */
  public list(): TeamPosition[] {
    const cutoff = this.nowMs() - GEO_STALE_MS;
    return [...this.positions.values()]
      .filter((p) => p.receivedMs >= cutoff)
      .sort((a, b) => b.receivedMs - a.receivedMs);
  }

  public setSharing(on: boolean): void {
    this.sharing = on;
    if (!on) this.own = null;
  }

  public isSharing(): boolean {
    return this.sharing;
  }

  /** A new fix from the phone. Sent at once the first time, then on the interval. */
  public updateOwn(p: GeoPosition): void {
    if (!this.sharing) return;
    const first = this.own === null;
    this.own = p;
    if (first) this.broadcast();
  }

  private tick(): void {
    this.broadcast();
    const before = this.positions.size;
    const cutoff = this.nowMs() - GEO_STALE_MS;
    for (const [k, p] of this.positions) if (p.receivedMs < cutoff) this.positions.delete(k);
    if (this.positions.size !== before) this.emit();
  }

  private broadcast(): void {
    if (!this.sharing || this.own === null) return;
    for (const l of this.link.getEstablishedLinks()) this.sendTo(l.linkId);
  }

  private sendTo(linkId: string): void {
    if (!this.sharing || this.own === null) return;
    let body: Uint8Array;
    try {
      body = encodeGeoMessage(this.own);
    } catch {
      return;
    }
    void this.link.sendChannelMessage(linkId, LinkChannel.GEO, body).then((r) => {
      if (!r.ok) this.logger.debug('geo send failed', { reason: r.reason });
    });
  }

  private onLifecycle(e: LinkLifecycleEvent): void {
    if (e.type === 'established') this.sendTo(e.linkId);
  }

  private onMessage(body: Uint8Array, peerIdHex: string | null): void {
    if (peerIdHex === null) return;
    const p = decodeGeoMessage(body);
    if (p === null) {
      this.logger.debug('geo message dropped');
      return;
    }
    const key = peerIdHex.toLowerCase();
    this.positions.set(key, { ...p, peerIdHex: key, receivedMs: this.nowMs() });
    this.emit();
  }

  private emit(): void {
    const list = this.list();
    for (const l of this.listeners) l(list);
  }
}
