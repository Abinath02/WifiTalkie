import { fieldDisplayText, parseFieldText } from '../core/fields';
import { fileDisplayText } from '../core/files';
import { pinDisplayText } from '../core/geo';
import { parseSosText } from '../core/sos';

import type { PublicTimelineMessage } from './chat';

/** Alert to post for one channel; `key` keeps one notification per channel. */
export interface MessageAlert {
  key: number;
  title: string;
  text: string;
}

export interface MessageNotifierDeps {
  /** Rooms this phone holds. */
  roomIds: () => Promise<number[]>;
  /** Newest messages of a room (any order). */
  latest: (roomId: number) => Promise<PublicTimelineMessage[]>;
  post: (alert: MessageAlert) => Promise<unknown>;
  cancelAll: () => void;
}

const SNIPPET_MAX = 120;

function senderName(m: PublicTimelineMessage): string {
  return m.authorName ?? m.authorPeerId.slice(0, 8);
}

function newer(a: PublicTimelineMessage, b: PublicTimelineMessage): boolean {
  return a.claimedAt !== b.claimedAt ? a.claimedAt > b.claimedAt : a.seq > b.seq;
}

/** Text of the alert for `count` unread messages in a channel, ending with `last`. */
export function buildMessageAlert(
  roomId: number,
  count: number,
  last: PublicTimelineMessage
): MessageAlert {
  // File and pin messages show their headline, never the marker line (ADR-044, ADR-046).
  const raw = fieldDisplayText(pinDisplayText(fileDisplayText(last.text)))
    .replace(/\s+/g, ' ')
    .trim();
  const snippet = raw.length > SNIPPET_MAX ? `${raw.slice(0, SNIPPET_MAX - 1)}…` : raw;
  return {
    key: roomId,
    title: `Ch ${roomId} · ${senderName(last)}`,
    text: count > 1 ? `${count} new messages · ${snippet}` : snippet,
  };
}

/**
 * Background chat alerts (ADR-041). While the app is in the background, every message from
 * someone else that arrives after the app left the foreground raises (or updates) one alert
 * per channel. Coming back to the foreground clears them. Message text is never logged.
 */
export class MessageNotifier {
  private readonly deps: MessageNotifierDeps;
  private background = false;
  private generation = 0;
  private readonly seen = new Set<string>();
  private readonly unread = new Map<number, { count: number; last: PublicTimelineMessage }>();
  private running: Promise<void> | null = null;
  private again = false;

  public constructor(deps: MessageNotifierDeps) {
    this.deps = deps;
  }

  /** The app left the foreground: what is already in the timeline does not alert. */
  public async enterBackground(): Promise<void> {
    if (this.background) return;
    this.background = true;
    this.generation += 1;
    const gen = this.generation;
    this.seen.clear();
    this.unread.clear();
    for (const roomId of await this.deps.roomIds()) {
      for (const m of await this.deps.latest(roomId)) {
        if (gen !== this.generation) return;
        this.seen.add(m.entryHashPrefix);
      }
    }
    // Anything that arrived while the snapshot was taken.
    if (gen === this.generation) this.timelineChanged();
  }

  public enterForeground(): void {
    this.background = false;
    this.generation += 1;
    this.unread.clear();
    this.deps.cancelAll();
  }

  /** Call on every timeline change; checks are coalesced, one at a time. */
  public timelineChanged(): Promise<void> {
    if (!this.background) return Promise.resolve();
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = this.check().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.timelineChanged();
      }
    });
    return this.running;
  }

  private async check(): Promise<void> {
    const gen = this.generation;
    for (const roomId of await this.deps.roomIds()) {
      const fresh = (await this.deps.latest(roomId)).filter(
        // SOS and "everybody out" have their own alarm (ADR-042, ADR-071).
        (m) =>
          !m.isSelf &&
          !this.seen.has(m.entryHashPrefix) &&
          parseSosText(m.text) === null &&
          parseFieldText(m.text)?.kind !== 'out'
      );
      if (gen !== this.generation || !this.background) return;
      if (fresh.length === 0) continue;
      for (const m of fresh) this.seen.add(m.entryHashPrefix);
      const newest = fresh.reduce((a, b) => (newer(b, a) ? b : a));
      const prev = this.unread.get(roomId);
      const last = prev !== undefined && newer(prev.last, newest) ? prev.last : newest;
      const count = (prev?.count ?? 0) + fresh.length;
      this.unread.set(roomId, { count, last });
      await this.deps.post(buildMessageAlert(roomId, count, last));
    }
  }
}
