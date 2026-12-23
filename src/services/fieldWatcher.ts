import { MemberRole } from '../core/identity';
import {
  deriveFieldStatus,
  encodeFieldText,
  type FieldMember,
  type FieldSignal,
  type FieldStatus,
  type SiteInfo,
} from '../core/fields';

import type { ChatResult, PublicMember, PublicTimelineMessage, PublicTimelinePage } from './chat';

/** Newest messages read on every change. */
export const FIELD_WINDOW = 200;
/** How many messages back the site info is searched once, after the app starts. */
export const FIELD_DEEP_WINDOW = 2000;

export interface FieldWatcherDeps {
  /** The main channel: every member holds it. Null without a team. */
  main: () => Promise<{ roomId: number; teamId: string } | null>;
  timeline: (
    roomId: number,
    cursor: Parameters<TimelineFn>[1],
    limit: number
  ) => Promise<ChatResult<PublicTimelinePage>>;
  members: () => Promise<PublicMember[]>;
  sendText: (roomId: number, text: string) => Promise<ChatResult<PublicTimelineMessage>>;
  nowSec: () => number;
  randomId: () => string;
  onStatus: (status: FieldStatus, members: FieldMember[]) => void;
}

type TimelineFn = (
  roomId: number,
  cursor?: PublicTimelinePage['nextCursor'] | undefined,
  limit?: number
) => Promise<ChatResult<PublicTimelinePage>>;

export function toFieldMember(m: PublicMember): FieldMember {
  return {
    peerIdHex: m.peerIdHex,
    name: m.name.trim() || m.shortIdHex.slice(0, 8),
    isSelf: m.isSelf,
    leads: m.role === MemberRole.ADMIN || m.role === MemberRole.SUPERVISOR,
  };
}

/**
 * Reads roll calls, check-ins and site info from the main channel's log (ADR-061) and sends them.
 * Checks are coalesced, one at a time.
 */
export class FieldWatcher {
  private readonly deps: FieldWatcherDeps;
  private running: Promise<void> | null = null;
  private again = false;
  /** Site info older than FIELD_WINDOW messages, found by the one deep search. */
  private olderSite: { team: string; messages: PublicTimelineMessage[] } | null = null;
  private status: FieldStatus | null = null;

  public constructor(deps: FieldWatcherDeps) {
    this.deps = deps;
  }

  public refresh(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = this.check()
      .catch(() => undefined)
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      });
    return this.running;
  }

  private async check(): Promise<void> {
    const main = await this.deps.main();
    if (main === null) {
      this.olderSite = null;
      this.publish([], []);
      return;
    }
    const { roomId } = main;
    const team = `${main.teamId}:${roomId}`;
    const page = await this.deps.timeline(roomId, undefined, FIELD_WINDOW);
    if (!page.ok) return;
    const members = (await this.deps.members()).map(toFieldMember);
    if (this.olderSite === null || this.olderSite.team !== team) {
      this.olderSite = { team, messages: [] };
      let cursor = page.value.nextCursor;
      for (let n = FIELD_WINDOW; cursor !== null && n < FIELD_DEEP_WINDOW; n += FIELD_WINDOW) {
        const older = await this.deps.timeline(roomId, cursor, FIELD_WINDOW);
        if (!older.ok) break;
        this.olderSite.messages.push(...older.value.messages);
        if (deriveFieldStatus(this.olderSite.messages, members, 0).site !== null) break;
        cursor = older.value.nextCursor;
      }
      // Only the site info is needed from the old part.
      const site = deriveFieldStatus(this.olderSite.messages, members, 0).site;
      this.olderSite.messages = this.olderSite.messages.filter(
        (m) => site !== null && m.claimedAt === site.at
      );
    }
    this.publish([...page.value.messages, ...this.olderSite.messages], members);
    this.keepSite(page.value.messages, members);
  }

  /** The newest site info stays known when newer messages push it out of the window. */
  private keepSite(messages: PublicTimelineMessage[], members: FieldMember[]): void {
    const site = deriveFieldStatus(messages, members, 0).site;
    if (site === null || this.olderSite === null) return;
    const m = messages.filter((x) => x.claimedAt === site.at);
    if (m.length > 0) this.olderSite.messages = m;
  }

  private publish(messages: PublicTimelineMessage[], members: FieldMember[]): void {
    this.status = deriveFieldStatus(messages, members, this.deps.nowSec());
    this.deps.onStatus(this.status, members);
  }

  private async send(signal: FieldSignal): Promise<string | null> {
    const main = await this.deps.main();
    if (main === null) return 'Join a team first.';
    const res = await this.deps.sendText(main.roomId, encodeFieldText(signal));
    await this.refresh();
    if (res.ok) return null;
    return res.error.code === 'INVALID_TEXT' ? 'That text is too long.' : res.error.message;
  }

  /** Each resolves null on success, else a message for the user. */
  public startRollCall(): Promise<string | null> {
    return this.send({ kind: 'roll', id: this.deps.randomId() });
  }

  public endRollCall(): Promise<string | null> {
    const roll = this.status?.roll ?? null;
    return roll === null ? Promise.resolve(null) : this.send({ kind: 'rollEnd', id: roll.id });
  }

  public checkIn(state: 'ok' | 'help'): Promise<string | null> {
    return this.send({ kind: 'checkIn', state, rollId: this.status?.roll?.id ?? null });
  }

  public publishSite(site: SiteInfo): Promise<string | null> {
    return this.send({ kind: 'site', site });
  }
}
