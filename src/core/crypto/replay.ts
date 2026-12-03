import { bytesToHex, isNewer, type PacketTypeValue } from '../protocol';

export const REPLAY_WINDOW_SIZE = 64;

export type ReplayRejectReason = 'REPLAY_DUPLICATE' | 'REPLAY_TOO_OLD';

export type ReplayCheckResult = { ok: true } | { ok: false; reason: ReplayRejectReason };

/**
 * 64-entry sliding replay window on unsigned 32-bit sequence numbers with RFC 1982 wraparound.
 * Uses two 32-bit bitmasks (Hermes-safe, no BigInt).
 *
 * Bit `k` (0 <= k < 64) represents sequence `(maxSeq - k) >>> 0`.
 * Bit 0 is always 1 once initialized (representing `maxSeq`).
 */
export class ReplayWindow {
  private initialized = false;
  private maxSeq = 0;
  private loMask = 0; // bits 0..31
  private hiMask = 0; // bits 32..63

  public getMaxSeq(): number | null {
    return this.initialized ? this.maxSeq : null;
  }

  public check(seq: number): ReplayCheckResult {
    const s = seq >>> 0;
    if (!this.initialized) {
      return { ok: true };
    }
    if (s === this.maxSeq) {
      return { ok: false, reason: 'REPLAY_DUPLICATE' };
    }
    if (isNewer(s, this.maxSeq)) {
      return { ok: true };
    }
    const age = (this.maxSeq - s) >>> 0;
    if (age >= REPLAY_WINDOW_SIZE) {
      return { ok: false, reason: 'REPLAY_TOO_OLD' };
    }
    const seen =
      age < 32 ? ((this.loMask >>> age) & 1) !== 0 : ((this.hiMask >>> (age - 32)) & 1) !== 0;
    if (seen) {
      return { ok: false, reason: 'REPLAY_DUPLICATE' };
    }
    return { ok: true };
  }

  /**
   * Checks `seq` and updates the window if accepted.
   * MUST ONLY be called AFTER packet AEAD authentication succeeds.
   */
  public accept(seq: number): ReplayCheckResult {
    const s = seq >>> 0;
    const verdict = this.check(s);
    if (!verdict.ok) {
      return verdict;
    }

    if (!this.initialized) {
      this.initialized = true;
      this.maxSeq = s;
      this.loMask = 1;
      this.hiMask = 0;
      return { ok: true };
    }

    if (isNewer(s, this.maxSeq)) {
      const delta = (s - this.maxSeq) >>> 0;
      if (delta >= REPLAY_WINDOW_SIZE) {
        this.loMask = 1;
        this.hiMask = 0;
      } else if (delta >= 32) {
        this.hiMask = (this.loMask << (delta - 32)) >>> 0;
        this.loMask = 1;
      } else {
        this.hiMask = ((this.hiMask << delta) | (this.loMask >>> (32 - delta))) >>> 0;
        this.loMask = ((this.loMask << delta) | 1) >>> 0;
      }
      this.maxSeq = s;
      return { ok: true };
    }

    const age = (this.maxSeq - s) >>> 0;
    if (age < 32) {
      this.loMask = (this.loMask | (1 << age)) >>> 0;
    } else {
      this.hiMask = (this.hiMask | (1 << (age - 32))) >>> 0;
    }
    return { ok: true };
  }
}

/**
 * Per-(senderShortId, sessionId, type) replay window table.
 */
export class ReplayWindowTable {
  private readonly windows = new Map<string, ReplayWindow>();
  private readonly maxEntries: number;

  public constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
  }

  private static makeKey(
    senderShortId: Uint8Array,
    sessionId: number,
    type: PacketTypeValue
  ): string {
    return `${bytesToHex(senderShortId)}:${sessionId >>> 0}:${type}`;
  }

  public getOrCreate(
    senderShortId: Uint8Array,
    sessionId: number,
    type: PacketTypeValue
  ): ReplayWindow {
    const key = ReplayWindowTable.makeKey(senderShortId, sessionId, type);
    const existing = this.windows.get(key);
    if (existing) {
      return existing;
    }
    if (this.windows.size >= this.maxEntries) {
      const oldestKey = this.windows.keys().next().value;
      if (oldestKey !== undefined) {
        this.windows.delete(oldestKey);
      }
    }
    const created = new ReplayWindow();
    this.windows.set(key, created);
    return created;
  }

  public get(
    senderShortId: Uint8Array,
    sessionId: number,
    type: PacketTypeValue
  ): ReplayWindow | undefined {
    return this.windows.get(ReplayWindowTable.makeKey(senderShortId, sessionId, type));
  }

  public clear(): void {
    this.windows.clear();
  }
}
