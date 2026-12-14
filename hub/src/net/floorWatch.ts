/**
 * Listens to the team's UDP voice/floor traffic (phones send it to every discovered teammate,
 * including the hub) and turns it into "who is talking on which channel". Packets are opened
 * with the room keys (AEAD + replay window); voice audio is not decoded or kept.
 */
import { createSocket, type Socket } from 'node:dgram';

import { openPacket, ReplayWindowTable, RoomKeyring, SubkeyCache } from '../../../src/core/crypto';
import { bytesToHex, FloorAction, PacketType } from '../../../src/core/protocol';

/** A talker is shown until STOP, or this long after its last floor/voice packet. */
export const TALK_HOLD_MS = 2_500;

export interface RoomTalker {
  roomId: number;
  holderShortIdHex: string;
  priority: number;
  sinceMs: number;
  lastMs: number;
}

export interface FloorWatchStats {
  received: number;
  opened: number;
  dropped: Record<string, number>;
}

export class FloorWatch {
  private keyring = new RoomKeyring();
  private readonly replay = new ReplayWindowTable();
  private readonly subkeys = new SubkeyCache();
  private readonly talkers = new Map<number, RoomTalker>();
  private readonly listeners = new Set<(talkers: RoomTalker[]) => void>();
  private readonly nowMs: () => number;
  private socket: Socket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly counters: FloorWatchStats = { received: 0, opened: 0, dropped: {} };

  public constructor(nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
  }

  public async start(port: number): Promise<number> {
    const sock = createSocket({ type: 'udp4' });
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(port, '0.0.0.0', () => {
        sock.off('error', reject);
        resolve();
      });
    });
    sock.on('error', () => undefined);
    sock.on('message', (msg) =>
      this.ingest(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength))
    );
    this.socket = sock;
    this.timer = setInterval(() => this.expire(), 500);
    return sock.address().port;
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
  }

  /** Replaces the keys used to open packets (all held epochs of all rooms). */
  public setKeys(keys: readonly { roomId: number; keyEpoch: number; key: Uint8Array }[]): void {
    const next = new RoomKeyring();
    for (const k of [...keys].sort((a, b) => a.keyEpoch - b.keyEpoch))
      next.setKey(k.roomId, k.keyEpoch, k.key);
    this.keyring = next;
    this.subkeys.clear();
  }

  public onChange(listener: (talkers: RoomTalker[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public list(): RoomTalker[] {
    return [...this.talkers.values()].sort((a, b) => a.roomId - b.roomId);
  }

  public stats(): FloorWatchStats {
    return { ...this.counters, dropped: { ...this.counters.dropped } };
  }

  /** Feeds one datagram (exposed for tests). */
  public ingest(bytes: Uint8Array): void {
    this.counters.received += 1;
    const res = openPacket(bytes, this.keyring, {
      replayTable: this.replay,
      subkeyCache: this.subkeys,
    });
    if (!res.ok) {
      this.counters.dropped[res.reason] = (this.counters.dropped[res.reason] ?? 0) + 1;
      return;
    }
    this.counters.opened += 1;
    const p = res.packet;
    const roomId = p.header.roomId;
    const shortId = bytesToHex(p.header.senderShortId);
    const now = this.nowMs();
    const cur = this.talkers.get(roomId);
    if (p.type === PacketType.FLOOR && p.action === FloorAction.STOP) {
      if (cur && cur.holderShortIdHex === shortId) {
        this.talkers.delete(roomId);
        this.emit();
      }
      return;
    }
    const priority = p.type === PacketType.FLOOR ? p.priority : (cur?.priority ?? 0);
    if (cur && cur.holderShortIdHex === shortId) {
      cur.lastMs = now;
      cur.priority = priority;
      return;
    }
    // A new holder: START, or voice/heartbeat from someone we had not seen start (joined mid-burst).
    if (cur && p.type === PacketType.VOICE && now - cur.lastMs < TALK_HOLD_MS) return;
    this.talkers.set(roomId, {
      roomId,
      holderShortIdHex: shortId,
      priority,
      sinceMs: now,
      lastMs: now,
    });
    this.emit();
  }

  private expire(): void {
    const now = this.nowMs();
    let changed = false;
    for (const [room, t] of this.talkers) {
      if (now - t.lastMs > TALK_HOLD_MS) {
        this.talkers.delete(room);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  private emit(): void {
    const list = this.list();
    for (const l of this.listeners) l(list);
  }
}
