/**
 * TCP link manager for the hub: the Node twin of TcpLinkManager.kt (wire compatible).
 *
 * Lifecycle per link: CONNECTING -> HANDSHAKE -> ESTABLISHED -> CLOSED.
 * - HANDSHAKE: HS1/HS2/HS3 session frames (types 16..18) are relayed byte-exact to/from LinkService.
 *   RECORD frames that arrive before keys are installed wait in a queue (the Kotlin responder pauses
 *   its socket reads instead; the effect is the same).
 * - ESTABLISHED: SecureChannel records; inner tag 0x00 = keepalive ping, 0x02 = pong,
 *   0x01 || payload = app message. 60 s without rx -> one ping, 120 s without rx -> close. What
 *   this side sends does not count: it says nothing about the peer (ADR-056).
 * - One established link per peer: a newer authenticated link replaces the older one (ADR-027).
 */
import { createServer, Socket, type Server } from 'node:net';

import { SecureChannel } from '../../../src/core/session/channel';
import {
  MAX_SESSION_MESSAGE_SIZE,
  RECORD_BODY_MAX,
  SESSION_FRAME_HEADER_SIZE,
  SESSION_FRAME_VERSION,
  SessionFrameType,
} from '../../../src/core/session/types';

export const KEEPALIVE_IDLE_MS = 60_000;
export const KEEPALIVE_MAX_MISSED = 2;
export const CONNECT_TIMEOUT_MS = 5_000;
export const HANDSHAKE_DEADLINE_MS = 10_000;
export const MAX_LINKS = 16;
export const MAX_HANDSHAKE_LINKS = 4;
/** One SecureChannel message is <= 65,536 B; 1 B is the inner tag. */
export const MAX_APP_MESSAGE_BYTES = MAX_SESSION_MESSAGE_SIZE - 1;

const TAG_PING = 0x00;
const TAG_APP = 0x01;
const TAG_PONG = 0x02;

export type LinkRole = 'initiator' | 'responder';

export type LinkEvent =
  | { type: 'linkOpened'; linkId: string; role: LinkRole; claimedPeerIdHex?: string }
  | { type: 'linkHandshakeFrame'; linkId: string; frame: Uint8Array }
  | { type: 'linkEstablished'; linkId: string; peerIdHex: string | null }
  | { type: 'linkMessage'; linkId: string; message: Uint8Array }
  | {
      type: 'linkClosed';
      linkId: string;
      reason: string;
      peerIdHex: string | null;
      wasEstablished: boolean;
    };

export type LinkActionResult = { ok: true } | { ok: false; reason: string };

interface Link {
  id: string;
  role: LinkRole;
  claimedPeerIdHex: string | null;
  peerIdHex: string | null;
  socket: Socket;
  connected: boolean;
  channel: SecureChannel | null;
  pendingRecords: Uint8Array[];
  rx: Buffer;
  lastRxMs: number;
  lastPingMs: number;
  openedMs: number;
  closed: boolean;
}

export interface LinkManagerOptions {
  onEvent: (e: LinkEvent) => void;
  nowMs?: () => number;
  keepaliveIdleMs?: number;
  log?: (msg: string) => void;
}

export class LinkManager {
  private readonly onEvent: (e: LinkEvent) => void;
  private readonly nowMs: () => number;
  private readonly keepaliveIdleMs: number;
  private readonly log: (msg: string) => void;
  private readonly links = new Map<string, Link>();
  private server: Server | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private boundPort = 0;

  public constructor(opts: LinkManagerOptions) {
    this.onEvent = opts.onEvent;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.keepaliveIdleMs = opts.keepaliveIdleMs ?? KEEPALIVE_IDLE_MS;
    this.log = opts.log ?? (() => undefined);
  }

  public get port(): number {
    return this.boundPort;
  }

  public async start(port: number, host = '0.0.0.0'): Promise<number> {
    if (this.server) return this.boundPort;
    const server = createServer((sock) => this.onInbound(sock));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => this.log(`tcp: server error ${err.message}`));
    this.server = server;
    const addr = server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
    // Tick well inside one idle period so a ping and its pong land before the miss check.
    this.timer = setInterval(
      () => this.tick(),
      Math.max(25, Math.min(1_000, Math.floor(this.keepaliveIdleMs / 4)))
    );
    return this.boundPort;
  }

  public stop(): void {
    for (const l of [...this.links.values()]) this.close(l, 'ENGINE_STOPPED');
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.server?.close();
    this.server = null;
    this.boundPort = 0;
  }

  public connect(
    ip: string,
    port: number,
    claimedPeerIdHex: string
  ): { ok: true; linkId: string } | { ok: false; reason: string } {
    if (!this.server) return { ok: false, reason: 'ENGINE_NOT_RUNNING' };
    if (this.links.size >= MAX_LINKS) return { ok: false, reason: 'LINK_CAP' };
    if (this.handshakeCount() >= MAX_HANDSHAKE_LINKS) return { ok: false, reason: 'HANDSHAKE_CAP' };
    const socket = new Socket();
    const link = this.newLink('initiator', socket, claimedPeerIdHex);
    socket.setNoDelay(true);
    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.once('timeout', () => {
      if (!link.connected) this.close(link, 'CONNECT_FAILED');
    });
    socket.connect(port, ip, () => {
      link.connected = true;
      socket.setTimeout(0);
      socket.setKeepAlive(true);
      link.lastRxMs = this.nowMs();
      this.emit({ type: 'linkOpened', linkId: link.id, role: 'initiator', claimedPeerIdHex });
    });
    this.wire(link);
    return { ok: true, linkId: link.id };
  }

  public sendHandshakeFrame(linkId: string, frame: Uint8Array): LinkActionResult {
    const link = this.links.get(linkId);
    if (!link) return { ok: false, reason: 'LINK_NOT_FOUND' };
    if (link.closed || link.channel || !link.connected)
      return { ok: false, reason: 'INVALID_PHASE' };
    if (frame.length < SESSION_FRAME_HEADER_SIZE || frame[1] !== SESSION_FRAME_VERSION) {
      return { ok: false, reason: 'INVALID_FRAME' };
    }
    const t = frame[0];
    if (t !== SessionFrameType.HS1 && t !== SessionFrameType.HS2 && t !== SessionFrameType.HS3) {
      return { ok: false, reason: 'INVALID_FRAME' };
    }
    this.write(link, frame);
    return { ok: true };
  }

  public setSessionKeys(
    linkId: string,
    role: LinkRole,
    sendKey: Uint8Array,
    recvKey: Uint8Array,
    peerIdHex?: string
  ): LinkActionResult {
    if (sendKey.length !== 32 || recvKey.length !== 32)
      return { ok: false, reason: 'INVALID_KEYS' };
    const link = this.links.get(linkId);
    if (!link) return { ok: false, reason: 'LINK_NOT_FOUND' };
    if (link.closed || link.channel) return { ok: false, reason: 'INVALID_PHASE' };
    if (link.role !== role) return { ok: false, reason: 'INVALID_ROLE' };
    const resolved = (peerIdHex ?? link.claimedPeerIdHex)?.toLowerCase() ?? null;
    if (resolved) {
      for (const other of this.links.values()) {
        if (other !== link && other.channel && other.peerIdHex === resolved) {
          this.close(other, 'REPLACED_BY_NEWER_LINK'); // newest link wins (ADR-027)
        }
      }
    }
    link.channel = new SecureChannel({ sendKey, recvKey });
    link.peerIdHex = resolved;
    link.lastRxMs = this.nowMs();
    this.emit({ type: 'linkEstablished', linkId, peerIdHex: resolved });
    const queued = link.pendingRecords.splice(0);
    for (const rec of queued) {
      if (link.closed) break;
      this.openRecord(link, rec);
    }
    return { ok: true };
  }

  public sendMessage(linkId: string, message: Uint8Array): LinkActionResult {
    const link = this.links.get(linkId);
    if (!link) return { ok: false, reason: 'LINK_NOT_FOUND' };
    if (link.closed || !link.channel) return { ok: false, reason: 'INVALID_PHASE' };
    if (message.length > MAX_APP_MESSAGE_BYTES) return { ok: false, reason: 'MESSAGE_TOO_LARGE' };
    const framed = new Uint8Array(1 + message.length);
    framed[0] = TAG_APP;
    framed.set(message, 1);
    return this.sealAndWrite(link, framed);
  }

  public closeLink(linkId: string, reason = 'CLOSED'): void {
    const link = this.links.get(linkId);
    if (link) this.close(link, reason);
  }

  /** Established peers (lowercase peerIdHex). */
  public establishedPeers(): Set<string> {
    const out = new Set<string>();
    for (const l of this.links.values()) if (l.channel && l.peerIdHex) out.add(l.peerIdHex);
    return out;
  }

  public stats(): { activeLinks: number; handshakeLinks: number; establishedLinks: number } {
    let est = 0;
    for (const l of this.links.values()) if (l.channel) est += 1;
    return {
      activeLinks: this.links.size,
      handshakeLinks: this.handshakeCount(),
      establishedLinks: est,
    };
  }

  private handshakeCount(): number {
    let n = 0;
    for (const l of this.links.values()) if (!l.channel) n += 1;
    return n;
  }

  private newLink(role: LinkRole, socket: Socket, claimed: string | null): Link {
    this.seq += 1;
    const id = `hub-${this.seq}`;
    const now = this.nowMs();
    const link: Link = {
      id,
      role,
      claimedPeerIdHex: claimed ? claimed.toLowerCase() : null,
      peerIdHex: null,
      socket,
      connected: role === 'responder',
      channel: null,
      pendingRecords: [],
      rx: Buffer.alloc(0),
      lastRxMs: now,
      lastPingMs: now,
      openedMs: now,
      closed: false,
    };
    this.links.set(id, link);
    return link;
  }

  private onInbound(socket: Socket): void {
    if (this.links.size >= MAX_LINKS || this.handshakeCount() >= MAX_HANDSHAKE_LINKS) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true);
    const link = this.newLink('responder', socket, null);
    this.wire(link);
    this.emit({ type: 'linkOpened', linkId: link.id, role: 'responder' });
  }

  private wire(link: Link): void {
    link.socket.on('data', (chunk: Buffer) => this.onData(link, chunk));
    link.socket.on('error', () =>
      this.close(link, link.connected ? 'SOCKET_ERROR' : 'CONNECT_FAILED')
    );
    link.socket.on('close', () =>
      this.close(link, link.connected ? 'PEER_CLOSED' : 'CONNECT_FAILED')
    );
  }

  private onData(link: Link, chunk: Buffer): void {
    if (link.closed) return;
    link.lastRxMs = this.nowMs();
    link.rx = link.rx.length === 0 ? chunk : Buffer.concat([link.rx, chunk]);
    while (!link.closed && link.rx.length >= SESSION_FRAME_HEADER_SIZE) {
      const type = link.rx[0];
      const version = link.rx[1];
      const bodyLen = link.rx.readUInt32BE(2);
      const known =
        type === SessionFrameType.HS1 ||
        type === SessionFrameType.HS2 ||
        type === SessionFrameType.HS3 ||
        type === SessionFrameType.RECORD;
      if (version !== SESSION_FRAME_VERSION || !known || bodyLen > RECORD_BODY_MAX) {
        this.close(link, 'INVALID_FRAME');
        return;
      }
      const total = SESSION_FRAME_HEADER_SIZE + bodyLen;
      if (link.rx.length < total) return;
      const frame = new Uint8Array(link.rx.subarray(0, total));
      link.rx = link.rx.subarray(total);
      if (type === SessionFrameType.RECORD) {
        if (link.channel) this.openRecord(link, frame);
        else if (link.pendingRecords.length < 8) link.pendingRecords.push(frame);
        else this.close(link, 'INVALID_FRAME');
      } else if (link.channel) {
        this.close(link, 'INVALID_FRAME'); // handshake frame after keys
      } else {
        this.emit({ type: 'linkHandshakeFrame', linkId: link.id, frame });
      }
    }
  }

  private openRecord(link: Link, frame: Uint8Array): void {
    const res = link.channel!.open(frame);
    if (!res.ok) {
      this.close(link, 'RECORD_FATAL');
      return;
    }
    const inner = res.message;
    if (inner === null) return; // more fragments to come
    if (inner.length === 0) {
      this.close(link, 'RECORD_FATAL');
      return;
    }
    if (inner[0] === TAG_PING) {
      this.sealAndWrite(link, Uint8Array.of(TAG_PONG));
    } else if (inner[0] === TAG_APP) {
      this.emit({ type: 'linkMessage', linkId: link.id, message: inner.slice(1) });
    } else if (inner[0] !== TAG_PONG) {
      this.close(link, 'RECORD_FATAL');
    }
  }

  private sealAndWrite(link: Link, framed: Uint8Array): LinkActionResult {
    const sealed = link.channel!.seal(framed);
    framed.fill(0);
    if (!sealed.ok) {
      if (sealed.reason === 'COUNTER_LIMIT' || sealed.reason === 'CHANNEL_CLOSED')
        this.close(link, 'RECORD_FATAL');
      return { ok: false, reason: sealed.reason };
    }
    for (const f of sealed.frames) this.write(link, f);
    return { ok: true };
  }

  private write(link: Link, bytes: Uint8Array): void {
    if (link.closed) return;
    link.socket.write(bytes);
  }

  private tick(): void {
    const now = this.nowMs();
    for (const link of [...this.links.values()]) {
      if (link.closed) continue;
      if (!link.channel) {
        if (now - link.openedMs > HANDSHAKE_DEADLINE_MS + CONNECT_TIMEOUT_MS)
          this.close(link, 'HANDSHAKE_TIMEOUT');
        continue;
      }
      if (now - link.lastRxMs >= this.keepaliveIdleMs * KEEPALIVE_MAX_MISSED) {
        this.close(link, 'KEEPALIVE_TIMEOUT');
      } else if (now - Math.max(link.lastRxMs, link.lastPingMs) >= this.keepaliveIdleMs) {
        link.lastPingMs = now;
        this.sealAndWrite(link, Uint8Array.of(TAG_PING));
      }
    }
  }

  private close(link: Link, reason: string): void {
    if (link.closed) return;
    link.closed = true;
    this.links.delete(link.id);
    link.channel?.close();
    link.pendingRecords = [];
    link.socket.destroy();
    this.emit({
      type: 'linkClosed',
      linkId: link.id,
      reason,
      peerIdHex: link.peerIdHex,
      wasEstablished: link.channel !== null,
    });
  }

  private emit(e: LinkEvent): void {
    // Native events reach JS asynchronously; keep that ordering contract for LinkService.
    setImmediate(() => {
      try {
        this.onEvent(e);
      } catch (err) {
        this.log(`tcp: event handler failed ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }
}
