import type { RandomSource } from './primitives';

export const ROOM_KEY_SIZE = 32;

/**
 * 8-bit serial number comparison for keyEpoch wraparound (modulo 256).
 * Returns true iff `a` is strictly newer than `b` within the forward half-space (1..127).
 */
export function isNewerEpoch(a: number, b: number): boolean {
  const ua = a & 0xff;
  const ub = b & 0xff;
  if (ua === ub) {
    return false;
  }
  const diff = (ua - ub) & 0xff;
  return diff < 0x80;
}

export function generateRoomKey(rng: RandomSource): Uint8Array {
  const key = rng.bytes(ROOM_KEY_SIZE);
  if (key.byteLength !== ROOM_KEY_SIZE) {
    throw new RangeError(
      `RandomSource returned ${key.byteLength} bytes, expected ${ROOM_KEY_SIZE}`
    );
  }
  return key.slice();
}

export interface RoomEpochEntry {
  keyEpoch: number;
  key: Uint8Array;
}

interface RoomSlots {
  current: RoomEpochEntry;
  previous: RoomEpochEntry | null;
}

export type KeyEvictionListener = (roomId: number, keyEpoch: number) => void;

/**
 * In-memory keyring mapping (roomId, keyEpoch u8) -> 32-byte RoomKey.
 * Retains at most two active epochs per room (current + previous) for zero-drop rotation.
 */
export class RoomKeyring {
  private readonly rooms = new Map<number, RoomSlots>();
  private readonly evictionListeners = new Set<KeyEvictionListener>();

  public onEvict(listener: KeyEvictionListener): () => void {
    this.evictionListeners.add(listener);
    return () => {
      this.evictionListeners.delete(listener);
    };
  }

  private emitEvict(roomId: number, keyEpoch: number): void {
    for (const listener of this.evictionListeners) {
      listener(roomId, keyEpoch);
    }
  }

  public setKey(roomId: number, keyEpoch: number, key: Uint8Array): void {
    if (!Number.isInteger(roomId) || roomId < 0 || roomId > 0xffffffff) {
      throw new RangeError(`roomId must be u32, got ${roomId}`);
    }
    if (!Number.isInteger(keyEpoch) || keyEpoch < 0 || keyEpoch > 0xff) {
      throw new RangeError(`keyEpoch must be u8, got ${keyEpoch}`);
    }
    if (key.byteLength !== ROOM_KEY_SIZE) {
      throw new RangeError(`RoomKey must be ${ROOM_KEY_SIZE} bytes, got ${key.byteLength}`);
    }

    const entry: RoomEpochEntry = { keyEpoch, key: key.slice() };
    const existing = this.rooms.get(roomId);

    if (!existing) {
      this.rooms.set(roomId, { current: entry, previous: null });
      return;
    }

    if (existing.current.keyEpoch === keyEpoch) {
      existing.current = entry;
      this.emitEvict(roomId, keyEpoch);
      return;
    }

    if (isNewerEpoch(keyEpoch, existing.current.keyEpoch)) {
      const evicted = existing.previous;
      existing.previous = existing.current;
      existing.current = entry;
      if (evicted !== null) {
        this.emitEvict(roomId, evicted.keyEpoch);
      }
      return;
    }

    // Older than current: keep as previous if it is the newest older epoch
    if (existing.previous === null) {
      existing.previous = entry;
      return;
    }
    if (existing.previous.keyEpoch === keyEpoch) {
      existing.previous = entry;
      this.emitEvict(roomId, keyEpoch);
      return;
    }
    if (isNewerEpoch(keyEpoch, existing.previous.keyEpoch)) {
      const evicted = existing.previous;
      existing.previous = entry;
      this.emitEvict(roomId, evicted.keyEpoch);
    }
  }

  public rotateKey(roomId: number, rng: RandomSource): RoomEpochEntry {
    const existing = this.rooms.get(roomId);
    const nextEpoch = existing ? (existing.current.keyEpoch + 1) & 0xff : 0;
    const key = generateRoomKey(rng);
    this.setKey(roomId, nextEpoch, key);
    return { keyEpoch: nextEpoch, key: key.slice() };
  }

  public getKey(roomId: number, keyEpoch: number): Uint8Array | null {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return null;
    }
    if (existing.current.keyEpoch === keyEpoch) {
      return existing.current.key.slice();
    }
    if (existing.previous !== null && existing.previous.keyEpoch === keyEpoch) {
      return existing.previous.key.slice();
    }
    return null;
  }

  public getCurrent(roomId: number): RoomEpochEntry | null {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return null;
    }
    return { keyEpoch: existing.current.keyEpoch, key: existing.current.key.slice() };
  }

  public listEpochs(roomId: number): number[] {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return [];
    }
    return existing.previous !== null
      ? [existing.current.keyEpoch, existing.previous.keyEpoch]
      : [existing.current.keyEpoch];
  }

  public listRoomIds(): number[] {
    return Array.from(this.rooms.keys()).sort((a, b) => a - b);
  }
}
