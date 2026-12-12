import {
  activeSosAlerts,
  encodeSosText,
  sosReasonLabel,
  type SosAlert,
  type SosMessageLike,
  type SosReason,
} from '../core/sos';

export interface SosAlarm {
  key: number;
  title: string;
  text: string;
}

export interface SosWatcherDeps {
  roomIds: () => Promise<number[]>;
  /** Newest messages of a room (any order). */
  latest: (roomId: number) => Promise<SosMessageLike[]>;
  nowSec: () => number;
  onActive: (alerts: SosAlert[]) => void;
  postAlarm: (alarm: SosAlarm) => Promise<unknown>;
  cancelAlarm: (key: number) => void;
}

/** Notification key for a member's SOS alarm: stable per member. */
export function sosAlarmKey(authorPeerId: string): number {
  const n = Number.parseInt(authorPeerId.slice(0, 6), 16);
  return Number.isFinite(n) ? n % 100 : 0;
}

export function buildSosAlarm(a: SosAlert): SosAlarm {
  const who = a.authorName ?? a.authorPeerId.slice(0, 8);
  return {
    key: sosAlarmKey(a.authorPeerId),
    title: `SOS: ${who}`,
    text: `${sosReasonLabel(a.reason)}. Open WifiTalkie and call them.`,
  };
}

/**
 * Watches the chat log for SOS signals (ADR-042), in the foreground and the background. A new
 * SOS from another member raises a loud alarm notification; their cancel removes it.
 * Checks are coalesced, one at a time.
 */
export class SosWatcher {
  private readonly deps: SosWatcherDeps;
  private readonly alarmed = new Map<string, string>(); // authorPeerId -> entryHashPrefix
  private running: Promise<void> | null = null;
  private again = false;

  public constructor(deps: SosWatcherDeps) {
    this.deps = deps;
  }

  public refresh(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = this.check().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    return this.running;
  }

  private async check(): Promise<void> {
    const all: SosMessageLike[] = [];
    for (const roomId of await this.deps.roomIds()) {
      all.push(...(await this.deps.latest(roomId)));
    }
    const active = activeSosAlerts(all, this.deps.nowSec());
    this.deps.onActive(active);

    const others = active.filter((a) => !a.isSelf);
    for (const a of others) {
      if (this.alarmed.get(a.authorPeerId) === a.entryHashPrefix) continue;
      this.alarmed.set(a.authorPeerId, a.entryHashPrefix);
      await this.deps.postAlarm(buildSosAlarm(a));
    }
    for (const peer of Array.from(this.alarmed.keys())) {
      if (!others.some((a) => a.authorPeerId === peer)) {
        this.alarmed.delete(peer);
        this.deps.cancelAlarm(sosAlarmKey(peer));
      }
    }
  }
}

export interface SosSenderDeps {
  roomIds: () => Promise<number[]>;
  send: (roomId: number, text: string) => Promise<boolean>;
  after: () => Promise<void>;
}

/** Sends an SOS or its cancel to every channel this phone holds (ADR-042). */
export async function sendSosSignal(
  deps: SosSenderDeps,
  kind: 'sos' | 'clear',
  reason: SosReason
): Promise<{ sent: number; failed: number }> {
  const text = encodeSosText({ kind, reason });
  let sent = 0;
  let failed = 0;
  for (const roomId of await deps.roomIds()) {
    if (await deps.send(roomId, text)) sent += 1;
    else failed += 1;
  }
  await deps.after();
  return { sent, failed };
}
