/**
 * Link HUD (ADR-043): pure helpers that turn the engine's Wi-Fi facts and cumulative voice
 * counters into the few words a radio user needs: how strong the Wi-Fi is, how much voice
 * was lost recently, and how many teammates are linked.
 */

export type SignalLevel = 'excellent' | 'good' | 'fair' | 'weak' | 'none';

export interface WifiLike {
  connected: boolean;
  rssi?: number;
  frequencyMhz?: number;
  linkSpeedMbps?: number;
}

export interface SignalView {
  level: SignalLevel;
  /** 0..4 filled bars. */
  bars: number;
  label: string;
  detail: string | null;
}

/** RSSI (dBm) to a level. Thresholds follow the common Android 4-bar scale. */
export function signalLevel(rssi: number): SignalLevel {
  if (rssi >= -55) return 'excellent';
  if (rssi >= -67) return 'good';
  if (rssi >= -75) return 'fair';
  return 'weak';
}

const BARS: Record<SignalLevel, number> = { excellent: 4, good: 3, fair: 2, weak: 1, none: 0 };
const LEVEL_LABEL: Record<SignalLevel, string> = {
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  weak: 'Weak',
  none: 'No Wi-Fi',
};

export function bandLabel(frequencyMhz: number | undefined): string | null {
  if (frequencyMhz === undefined || frequencyMhz <= 0) return null;
  if (frequencyMhz >= 2400 && frequencyMhz < 2500) return '2.4 GHz';
  if (frequencyMhz >= 4900 && frequencyMhz < 5925) return '5 GHz';
  if (frequencyMhz >= 5925 && frequencyMhz <= 7125) return '6 GHz';
  return null;
}

export function signalView(info: WifiLike): SignalView {
  if (info.connected && info.rssi === undefined) {
    // iOS does not tell apps the signal strength.
    return {
      level: 'none',
      bars: 0,
      label: 'On Wi-Fi',
      detail: 'iPhone hides the signal strength',
    };
  }
  if (!info.connected || info.rssi === undefined) {
    // A phone that is itself the hotspot is not a Wi-Fi client: there is no RSSI to show.
    return { level: 'none', bars: 0, label: LEVEL_LABEL.none, detail: 'Hotspot or not on Wi-Fi' };
  }
  const level = signalLevel(info.rssi);
  const parts = [`${info.rssi} dBm`];
  const band = bandLabel(info.frequencyMhz);
  if (band) parts.push(band);
  if (info.linkSpeedMbps !== undefined && info.linkSpeedMbps > 0) {
    parts.push(`${info.linkSpeedMbps} Mbps`);
  }
  return { level, bars: BARS[level], label: LEVEL_LABEL[level], detail: parts.join(' · ') };
}

export interface RxSenderLike {
  roomId: number;
  senderShortIdHex: string;
  framesReceived: number;
  seqGaps: number;
}

export interface LossReading {
  /** Lost share of voice frames in percent, or null before any voice was heard. */
  pct: number | null;
  /** Frames the reading is based on. */
  frames: number;
  /** True while voice arrived within the window; false = value from the last talk. */
  live: boolean;
}

interface Sample {
  tMs: number;
  recv: number;
  gaps: number;
}

/** Window for the live loss figure. */
export const LOSS_WINDOW_MS = 15_000;
/** Fewer frames than this (~0.4 s of voice) give no new reading. */
export const LOSS_MIN_FRAMES = 20;

/**
 * Voice loss from cumulative per-sender counters (frames received, sequence gaps). Keeps a
 * short history of totals; the reading is the gap share over the last LOSS_WINDOW_MS. When the
 * window had too little voice, the last reading is kept and marked not live.
 */
export class LossTracker {
  private samples: Sample[] = [];
  private last: LossReading = { pct: null, frames: 0, live: false };

  update(senders: readonly RxSenderLike[], nowMs: number): LossReading {
    let recv = 0;
    let gaps = 0;
    for (const s of senders) {
      recv += s.framesReceived;
      gaps += s.seqGaps;
    }
    const prev = this.samples[this.samples.length - 1];
    if (prev && (recv < prev.recv || gaps < prev.gaps)) {
      // Counters were reset (engine restart or a stats reset): start over, keep the old reading.
      this.samples = [];
    }
    this.samples.push({ tMs: nowMs, recv, gaps });
    // Keep one sample at or before the window start as the baseline.
    while (this.samples.length > 2 && this.samples[1].tMs <= nowMs - LOSS_WINDOW_MS) {
      this.samples.shift();
    }
    const base = this.samples[0];
    const dRecv = recv - base.recv;
    const dGaps = gaps - base.gaps;
    const frames = dRecv + dGaps;
    if (frames >= LOSS_MIN_FRAMES) {
      this.last = { pct: (dGaps / frames) * 100, frames, live: true };
    } else {
      this.last = { ...this.last, live: false };
    }
    return this.last;
  }

  reset(): void {
    this.samples = [];
    this.last = { pct: null, frames: 0, live: false };
  }
}

export type LossLevel = 'good' | 'fair' | 'bad' | 'unknown';

export function lossLevel(pct: number | null): LossLevel {
  if (pct === null) return 'unknown';
  if (pct < 2) return 'good';
  if (pct < 8) return 'fair';
  return 'bad';
}

/** Value and caption for the HUD's voice cell. */
export function formatLoss(reading: LossReading): { value: string; caption: string } {
  if (reading.pct === null) return { value: '–', caption: 'Voice loss' };
  const pct = reading.pct < 10 ? reading.pct.toFixed(1) : Math.round(reading.pct).toString();
  return { value: `${pct}%`, caption: reading.live ? 'Voice loss' : 'Loss, last talk' };
}
