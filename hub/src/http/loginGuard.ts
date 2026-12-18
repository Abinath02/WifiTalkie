/**
 * Limits console PIN guesses (ADR-051). Two layers:
 *
 * - Per address: 5 wrong PINs in a minute blocks that address until the minute has passed.
 * - Whole hub: every 10th wrong PIN (from any address but the laptop itself) locks the login
 *   for everyone except loopback, 1 min the first time and doubling up to 1 h. An attacker who
 *   spreads guesses over many addresses then gets about 10 tries an hour. The laptop
 *   (127.0.0.1 / ::1) is never locked out by the hub-wide lock, so the operator can always log in.
 *
 * Kept in memory only: the PIN is new on each start, so the count starts over with it.
 */

export const ADDRESS_WINDOW_MS = 60_000;
export const ADDRESS_MAX_FAILS = 5;
export const GLOBAL_STEP = 10;
export const GLOBAL_FIRST_LOCK_MS = 60_000;
export const GLOBAL_MAX_LOCK_MS = 60 * 60_000;
/** Address records older than this are dropped so the map cannot grow without bound. */
const ADDRESS_FORGET_MS = 10 * 60_000;
const MAX_ADDRESSES = 4096;

export type LoginVerdict =
  { ok: true } | { ok: false; scope: 'address' | 'hub'; retryAfterMs: number };

export interface FailResult {
  /** Wrong PINs counted toward the hub-wide lock since the hub started (loopback not counted). */
  totalFails: number;
  /** Set when this failure started a hub-wide lock. */
  lockedForMs: number | null;
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

/**
 * Loopback, private LAN, link-local, carrier-grade NAT (Tailscale's 100.64/10) or IPv6 ULA.
 * Used to refuse a PIN sent over plain HTTP from anywhere else.
 */
export function isLocalAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (isLoopback(address)) return true;
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  const p = v4.split('.').map(Number);
  if (p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return (
      p[0] === 10 ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
    );
  }
  const lower = address.toLowerCase();
  return /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower);
}

export class LoginGuard {
  private readonly perAddress = new Map<string, number[]>();
  private totalFails = 0;
  private lockedUntil = 0;
  private readonly now: () => number;

  public constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Whether `address` may try a PIN right now. */
  public check(address: string | undefined): LoginVerdict {
    const now = this.now();
    const key = address ?? '?';
    const recent = this.recent(key, now);
    if (recent.length >= ADDRESS_MAX_FAILS) {
      return { ok: false, scope: 'address', retryAfterMs: recent[0] + ADDRESS_WINDOW_MS - now };
    }
    if (!isLoopback(address) && now < this.lockedUntil) {
      return { ok: false, scope: 'hub', retryAfterMs: this.lockedUntil - now };
    }
    return { ok: true };
  }

  /** Records a wrong PIN from `address`. */
  public fail(address: string | undefined): FailResult {
    const now = this.now();
    const key = address ?? '?';
    const recent = this.recent(key, now);
    recent.push(now);
    this.perAddress.set(key, recent);
    this.prune(now);
    if (isLoopback(address)) return { totalFails: this.totalFails, lockedForMs: null };
    this.totalFails += 1;
    if (this.totalFails % GLOBAL_STEP !== 0) {
      return { totalFails: this.totalFails, lockedForMs: null };
    }
    const k = this.totalFails / GLOBAL_STEP - 1;
    const ms = Math.min(GLOBAL_FIRST_LOCK_MS * 2 ** Math.min(k, 30), GLOBAL_MAX_LOCK_MS);
    this.lockedUntil = now + ms;
    return { totalFails: this.totalFails, lockedForMs: ms };
  }

  private recent(key: string, now: number): number[] {
    return (this.perAddress.get(key) ?? []).filter((t) => now - t < ADDRESS_WINDOW_MS);
  }

  /** Runs only when the table is full, and halves it, so the cost is spread over many calls. */
  private prune(now: number): void {
    if (this.perAddress.size <= MAX_ADDRESSES) return;
    for (const [key, times] of this.perAddress) {
      if (now - times[times.length - 1] > ADDRESS_FORGET_MS) this.perAddress.delete(key);
    }
    // Still more than half full: drop the oldest entries (Map keeps insertion order).
    for (const key of this.perAddress.keys()) {
      if (this.perAddress.size <= MAX_ADDRESSES / 2) break;
      this.perAddress.delete(key);
    }
  }
}
