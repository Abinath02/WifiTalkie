/**
 * The hub's floor + voice engine: what EngineCore.kt does on a phone, on top of the shared TS
 * floor reducer (docs/PROTOCOL.md section 7).
 *
 * - Receives the team's UDP voice/floor packets (phones fan out to every discovered teammate,
 *   including the hub), opens them with the room keys (AEAD + replay window) and runs one floor
 *   state per room. Voice from the current holder is handed to listeners as raw Opus frames.
 * - Talks: PTT down/up and Opus frames from the console become sealed FLOOR/VOICE packets,
 *   fanned out to every live team peer, with the same heartbeats, repeats and contention rules.
 * - Seq per (room, packet type), a random sessionId per start (rotated before seq could repeat),
 *   floorSeq saved per room so a restart never reuses one (ADR-037).
 */
import { createSocket, type Socket } from 'node:dgram';
import { randomBytes } from 'node:crypto';

import {
  needsSessionRotation,
  openPacket,
  ReplayWindowTable,
  RoomKeyring,
  sealPacket,
  SubkeyCache,
} from '../../../src/core/crypto';
import { createInitialFloorState, reduce } from '../../../src/core/floor';
import type { FloorEffect, FloorEvent, FloorState } from '../../../src/core/floor';
import {
  AudioCodec,
  bytesEqual,
  bytesToHex,
  FloorAction,
  MAX_SECURE_VOICE_PAYLOAD_BYTES,
  PacketFlags,
  PacketType,
  VOICE_SAMPLES_PER_FRAME,
  type FloorPriorityValue,
} from '../../../src/core/protocol';

/** Same gap as FloorSeqStore.RESTART_GAP on Android. */
export const FLOOR_SEQ_RESTART_GAP = 16;
const MAX_ACTIVE_TICK_MS = 50;

export interface RoomTalker {
  roomId: number;
  holderShortIdHex: string;
  priority: number;
  sinceMs: number;
  lastMs: number;
  /** True when the hub itself holds the floor. */
  local: boolean;
}

export interface VoiceFrame {
  roomId: number;
  holderShortIdHex: string;
  seq: number;
  timestamp: number;
  opus: Uint8Array;
}

export type LocalFloorEvent =
  | { type: 'talking'; roomId: number }
  | { type: 'busy'; roomId: number; holderShortIdHex: string }
  | { type: 'lost'; roomId: number; winnerShortIdHex: string }
  | { type: 'stopped'; roomId: number };

export interface UdpTarget {
  ip: string;
  port: number;
}

export interface FloorSeqStore {
  load(shortIdHex: string, roomId: number): number | null;
  save(shortIdHex: string, roomId: number, floorSeq: number): void;
}

/**
 * A sealed packet the engine accepted (authentic, not a replay) or sent itself. source is 'lan'
 * for UDP, the bridge link id for tunnelled packets, and null for the hub's own packets.
 */
export interface PacketTap {
  bytes: Uint8Array;
  type: number;
  source: string | null;
}

export interface VoiceEngineStats {
  received: number;
  opened: number;
  voiceForwarded: number;
  txFloor: number;
  txVoice: number;
  txDatagrams: number;
  dropped: Record<string, number>;
}

export interface VoiceEngineOptions {
  nowMs?: () => number;
  floorSeqStore?: FloorSeqStore;
  /** Tests capture datagrams instead of sending them. */
  send?: (bytes: Uint8Array, target: UdpTarget) => void;
}

export class VoiceEngine {
  private keyring = new RoomKeyring();
  private readonly replay = new ReplayWindowTable();
  private readonly subkeys = new SubkeyCache();
  private readonly floors = new Map<number, FloorState>();
  private readonly since = new Map<number, number>();
  private readonly txSeq = new Map<string, number>();
  private readonly voiceTs = new Map<number, number>();
  private readonly talkerListeners = new Set<(talkers: RoomTalker[]) => void>();
  private readonly voiceListeners = new Set<(frame: VoiceFrame) => void>();
  private readonly localListeners = new Set<(e: LocalFloorEvent) => void>();
  private readonly packetListeners = new Set<(p: PacketTap) => void>();
  private readonly nowMs: () => number;
  private readonly seqStore: FloorSeqStore | null;
  private readonly sendFn: ((bytes: Uint8Array, target: UdpTarget) => void) | null;
  private sessionId = randomU32();
  private localShortId: Uint8Array | null = null;
  private localPriority: FloorPriorityValue = 0;
  private targets: () => UdpTarget[] = () => [];
  private socket: Socket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly counters: VoiceEngineStats = {
    received: 0,
    opened: 0,
    voiceForwarded: 0,
    txFloor: 0,
    txVoice: 0,
    txDatagrams: 0,
    dropped: {},
  };

  public constructor(opts: VoiceEngineOptions = {}) {
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.seqStore = opts.floorSeqStore ?? null;
    this.sendFn = opts.send ?? null;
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
    return sock.address().port;
  }

  public stop(): void {
    for (const [roomId, st] of this.floors) {
      if (st.status === 'TALKING') this.pttUp(roomId);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
  }

  /** Our 8-byte sender id and floor priority (from the team role). Resets floor state on change. */
  public setLocal(shortIdHex: string, priority: FloorPriorityValue): void {
    const id = hexBytes(shortIdHex);
    if (id.length !== 8) return;
    const changed = !this.localShortId || !bytesEqual(this.localShortId, id);
    this.localShortId = id;
    if (changed || priority !== this.localPriority) this.floors.clear();
    this.localPriority = priority;
  }

  /** Where floor/voice packets go: every live team peer's UDP address. */
  public setTargets(fn: () => UdpTarget[]): void {
    this.targets = fn;
  }

  /** Replaces the keys used to open and seal packets (all held epochs of all rooms). */
  public setKeys(keys: readonly { roomId: number; keyEpoch: number; key: Uint8Array }[]): void {
    const next = new RoomKeyring();
    for (const k of [...keys].sort((a, b) => a.keyEpoch - b.keyEpoch))
      next.setKey(k.roomId, k.keyEpoch, k.key);
    this.keyring = next;
    this.subkeys.clear();
  }

  public onChange(listener: (talkers: RoomTalker[]) => void): () => void {
    this.talkerListeners.add(listener);
    return () => this.talkerListeners.delete(listener);
  }

  public onVoice(listener: (frame: VoiceFrame) => void): () => void {
    this.voiceListeners.add(listener);
    return () => this.voiceListeners.delete(listener);
  }

  /** Every fresh team packet, received or sent (the internet bridge forwards these). */
  public onPacket(listener: (p: PacketTap) => void): () => void {
    this.packetListeners.add(listener);
    return () => this.packetListeners.delete(listener);
  }

  /** Sends already-sealed bytes (a teammate's packet from the bridge) to the LAN peers. */
  public relayToLan(bytes: Uint8Array, repeat: number): void {
    this.sendToTargets(bytes, Math.max(1, repeat));
  }

  public onLocal(listener: (e: LocalFloorEvent) => void): () => void {
    this.localListeners.add(listener);
    return () => this.localListeners.delete(listener);
  }

  /** Rooms with a holder (a teammate or the hub itself). */
  public list(): RoomTalker[] {
    const out: RoomTalker[] = [];
    for (const [roomId, st] of this.floors) {
      if (st.status === 'IDLE' || !st.holder) continue;
      out.push({
        roomId,
        holderShortIdHex: bytesToHex(st.holder.shortId),
        priority: st.holder.priority,
        sinceMs: this.since.get(roomId) ?? st.holder.startedMs,
        lastMs: st.holder.lastHeardMs,
        local: st.status === 'TALKING',
      });
    }
    return out.sort((a, b) => a.roomId - b.roomId);
  }

  public isTalking(roomId: number): boolean {
    return this.floors.get(roomId)?.status === 'TALKING';
  }

  public stats(): VoiceEngineStats {
    return { ...this.counters, dropped: { ...this.counters.dropped } };
  }

  // ---- talk ----

  public pttDown(roomId: number): void {
    if (!this.localShortId) return;
    if (!this.keyring.getCurrent(roomId)) {
      this.drop('NO_ROOM_KEY');
      return;
    }
    const st = this.room(roomId);
    if (st.status === 'TALKING') return;
    this.step(roomId, { type: 'PTT_DOWN' });
  }

  public pttUp(roomId: number): void {
    if (this.floors.get(roomId)?.status !== 'TALKING') return;
    this.step(roomId, { type: 'PTT_UP' });
  }

  /** Seals and fans out one Opus frame while the hub holds the floor in `roomId`. */
  public sendVoiceFrame(roomId: number, opus: Uint8Array): boolean {
    const shortId = this.localShortId;
    if (!shortId || this.floors.get(roomId)?.status !== 'TALKING') return false;
    if (opus.length === 0 || opus.length > MAX_SECURE_VOICE_PAYLOAD_BYTES) return false;
    const current = this.keyring.getCurrent(roomId);
    if (!current) return false;
    const ts = this.voiceTs.get(roomId) ?? 0;
    this.voiceTs.set(roomId, (ts + VOICE_SAMPLES_PER_FRAME) >>> 0);
    const wire = sealPacket(
      {
        type: PacketType.VOICE,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: shortId,
          roomId,
          keyEpoch: current.keyEpoch,
          sessionId: this.sessionId,
        },
        seq: this.nextSeq(roomId, PacketType.VOICE),
        timestamp: ts,
        codec: AudioCodec.OPUS_16KHZ_MONO_20MS,
        payload: opus,
      },
      current.key,
      this.subkeys
    );
    current.key.fill(0);
    this.counters.txVoice += 1;
    this.fanOut(wire, PacketType.VOICE, 1);
    return true;
  }

  // ---- receive ----

  /** Feeds one datagram: from UDP ('lan') or from a bridge link (its id). */
  public ingest(bytes: Uint8Array, source = 'lan'): void {
    this.counters.received += 1;
    if (!this.localShortId) {
      this.drop('NO_LOCAL_IDENTITY');
      return;
    }
    const res = openPacket(bytes, this.keyring, {
      replayTable: this.replay,
      subkeyCache: this.subkeys,
    });
    if (!res.ok) {
      this.drop(res.reason);
      return;
    }
    const p = res.packet;
    if (bytesEqual(p.header.senderShortId, this.localShortId)) {
      this.drop('OWN_PACKET'); // our own packet coming back over a bridge
      return;
    }
    this.counters.opened += 1;
    this.emitPacket({ bytes: bytes.slice(), type: p.type, source });
    const roomId = p.header.roomId;
    if (p.type === PacketType.FLOOR) {
      this.step(roomId, { type: 'RX_FLOOR', packet: p });
      return;
    }
    this.step(roomId, { type: 'RX_VOICE', senderShortId: p.header.senderShortId });
    const after = this.floors.get(roomId);
    if (
      after?.status === 'RECEIVING' &&
      after.holder &&
      bytesEqual(after.holder.shortId, p.header.senderShortId)
    ) {
      this.counters.voiceForwarded += 1;
      const frame: VoiceFrame = {
        roomId,
        holderShortIdHex: bytesToHex(p.header.senderShortId),
        seq: p.seq,
        timestamp: p.timestamp,
        opus: p.payload,
      };
      for (const l of this.voiceListeners) {
        try {
          l(frame);
        } catch {
          // isolate listeners
        }
      }
    } else {
      this.drop('VOICE_NOT_HOLDER');
    }
  }

  // ---- internals ----

  private room(roomId: number): FloorState {
    const existing = this.floors.get(roomId);
    if (existing) return existing;
    const shortId = this.localShortId!;
    const initial = createInitialFloorState({
      roomId,
      localShortId: shortId,
      localPriority: this.localPriority,
    });
    let saved: number | null = null;
    try {
      saved = this.seqStore?.load(bytesToHex(shortId), roomId) ?? null;
    } catch {
      saved = null;
    }
    const created: FloorState = {
      ...initial,
      localFloorSeq: saved === null ? 0 : (saved + FLOOR_SEQ_RESTART_GAP) & 0xffff,
    };
    this.floors.set(roomId, created);
    return created;
  }

  private step(roomId: number, event: FloorEvent): void {
    const before = this.room(roomId);
    const prevHolder = before.holder ? bytesToHex(before.holder.shortId) : null;
    const prevStatus = before.status;
    const t = reduce(before, event, this.nowMs());
    this.floors.set(roomId, t.state);
    const holder = t.state.holder ? bytesToHex(t.state.holder.shortId) : null;
    if (holder !== prevHolder || t.state.status !== prevStatus) {
      if (holder && holder !== prevHolder) this.since.set(roomId, this.nowMs());
      if (!holder) this.since.delete(roomId);
    }
    this.dispatch(roomId, t.effects);
    if (holder !== prevHolder || t.state.status !== prevStatus) this.emitTalkers();
    this.schedule();
  }

  private dispatch(roomId: number, effects: FloorEffect[]): void {
    // Losing the floor comes as STOP_CAPTURE + EMIT_FLOOR_LOST: report it once, as "lost".
    const lost = effects.some((e) => e.type === 'EMIT_FLOOR_LOST');
    for (const e of effects) {
      switch (e.type) {
        case 'SEND_FLOOR':
          this.sendFloor(roomId, e.action, e.priority, e.floorSeq, e.repeat);
          break;
        case 'START_CAPTURE':
          this.voiceTs.set(roomId, 0);
          this.emitLocal({ type: 'talking', roomId });
          break;
        case 'STOP_CAPTURE':
          if (!lost) this.emitLocal({ type: 'stopped', roomId });
          break;
        case 'EMIT_BUSY':
          this.emitLocal({ type: 'busy', roomId, holderShortIdHex: bytesToHex(e.holder) });
          break;
        case 'EMIT_FLOOR_LOST':
          this.emitLocal({ type: 'lost', roomId, winnerShortIdHex: bytesToHex(e.winner) });
          break;
        default:
          break; // playback start/stop: the console follows the voice frames themselves
      }
    }
  }

  private sendFloor(
    roomId: number,
    action: number,
    priority: FloorPriorityValue,
    floorSeq: number,
    repeat: number
  ): void {
    const shortId = this.localShortId;
    if (!shortId) return;
    if (action === FloorAction.START) {
      try {
        this.seqStore?.save(bytesToHex(shortId), roomId, floorSeq);
      } catch {
        // a lost save only costs the restart gap
      }
    }
    const current = this.keyring.getCurrent(roomId);
    if (!current) {
      this.drop('NO_ROOM_KEY');
      return;
    }
    // Seal once, send the same bytes `repeat` times (never reuse a nonce).
    const wire = sealPacket(
      {
        type: PacketType.FLOOR,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: shortId,
          roomId,
          keyEpoch: current.keyEpoch,
          sessionId: this.sessionId,
        },
        action: action as 1 | 2 | 3,
        priority,
        floorSeq,
        seq: this.nextSeq(roomId, PacketType.FLOOR),
      },
      current.key,
      this.subkeys
    );
    current.key.fill(0);
    this.counters.txFloor += 1;
    this.fanOut(wire, PacketType.FLOOR, Math.max(1, repeat));
  }

  private nextSeq(roomId: number, type: number): number {
    const key = `${roomId}/${type}`;
    let seq = this.txSeq.get(key) ?? 0;
    if (needsSessionRotation(seq)) {
      const prev = this.sessionId;
      do this.sessionId = randomU32();
      while (this.sessionId === prev);
      this.txSeq.clear();
      seq = 0;
    }
    this.txSeq.set(key, (seq + 1) >>> 0);
    return seq;
  }

  private fanOut(wire: Uint8Array, type: number, repeat: number): void {
    this.emitPacket({ bytes: wire, type, source: null });
    this.sendToTargets(wire, repeat);
  }

  private sendToTargets(wire: Uint8Array, repeat: number): void {
    const targets = this.targets();
    for (let r = 0; r < repeat; r += 1) {
      for (const t of targets) {
        this.counters.txDatagrams += 1;
        if (this.sendFn) this.sendFn(wire, t);
        else this.socket?.send(wire, t.port, t.ip);
      }
    }
  }

  /** Drives heartbeats, the receive watchdog and the max talk time while any room is active. */
  private schedule(): void {
    if (this.timer) return;
    const active = [...this.floors.values()].some((s) => s.status !== 'IDLE');
    if (!active) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
    }, MAX_ACTIVE_TICK_MS);
    this.timer.unref?.();
  }

  /** Exposed for tests. */
  public tick(): void {
    for (const [roomId, st] of [...this.floors]) {
      if (st.status !== 'IDLE') this.step(roomId, { type: 'TICK' });
    }
    this.schedule();
  }

  private drop(reason: string): void {
    this.counters.dropped[reason] = (this.counters.dropped[reason] ?? 0) + 1;
  }

  private emitTalkers(): void {
    const list = this.list();
    for (const l of this.talkerListeners) l(list);
  }

  private emitPacket(p: PacketTap): void {
    for (const l of this.packetListeners) {
      try {
        l(p);
      } catch {
        // isolate listeners
      }
    }
  }

  private emitLocal(e: LocalFloorEvent): void {
    for (const l of this.localListeners) {
      try {
        l(e);
      } catch {
        // isolate listeners
      }
    }
  }
}

function randomU32(): number {
  return randomBytes(4).readUInt32BE(0);
}

function hexBytes(hex: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) return new Uint8Array(0);
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}
