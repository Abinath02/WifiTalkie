import { MemberRole } from '../core/identity';
import {
  casualtyText,
  dangerText,
  canEndEvacuation,
  deriveFieldStatus,
  encodeFieldText,
  evacuationAlarm,
  fieldReminders,
  jobText,
  moreJob,
  moreJobText,
  parseFieldText,
  sameSupply,
  shiftReport,
  type CheckInState,
  type DangerLevel,
  type EvacuationAlarm,
  type FieldMember,
  type FieldSignal,
  type FieldStatus,
  type HurtCheck,
  type HurtEnd,
  type JobMove,
  type Reminder,
  type SiteInfo,
  type SupplyLevel,
} from '../core/fields';

import type { ChatResult, PublicMember, PublicTimelineMessage, PublicTimelinePage } from './chat';

/** Newest messages read on every change. */
export const FIELD_WINDOW = 200;
/** How many messages back the site info and open trips are searched. */
export const FIELD_DEEP_WINDOW = 2000;
/** The old part is searched again after this time: a sync can add messages in the middle. */
export const FIELD_DEEP_EVERY_SEC = 10 * 60;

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
  /** Is the engine running? Offline, this phone cannot say who is late. */
  online: () => boolean;
  /** Replaces the notifications the phone has planned (ADR-063, ADR-064). */
  onReminders: (reminders: Reminder[]) => void;
  /** Everybody out (ADR-071): sounds until the person answers. Null stops it. */
  onAlarm: (alarm: EvacuationAlarm | null) => void;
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

/** Messages that still count after newer ones pushed them out of the window. */
function stillNeeded(m: PublicTimelineMessage, status: FieldStatus): boolean {
  const s = parseFieldText(m.text);
  if (s === null) return false;
  if (s.kind === 'site') return m.claimedAt === status.site?.at;
  const calls = status.roll?.out?.calls ?? [];
  if (s.kind === 'out') return calls.some((c) => c.id === s.id);
  if (s.kind === 'roll') return s.id === status.roll?.id;
  if (s.kind === 'checkIn' || s.kind === 'tripEnd') {
    const last = status.lastCheckIn.get(m.authorPeerId.toLowerCase());
    if (last?.at === m.claimedAt) return true;
    if (s.kind !== 'checkIn' || s.rollId === null) return false;
    return s.rollId === status.roll?.id || calls.some((c) => c.id === s.rollId);
  }
  if (s.kind === 'danger') return status.dangers.some((d) => d.id === s.id);
  if (s.kind === 'job' || s.kind === 'jobMove') return status.jobs.some((j) => j.id === s.id);
  if (s.kind === 'hurt' || s.kind === 'hurtCheck') return status.hurt.some((c) => c.id === s.id);
  if (s.kind === 'stock') return status.supplies.some((x) => x.id === s.id && x.at === m.claimedAt);
  return s.kind === 'trip' && status.trips.some((t) => t.id === s.id);
}

/**
 * Reads roll calls, check-ins, trips, dangers, jobs, hurt people, supplies and site info from the main
 * channel's log (ADR-061) and sends them.
 * Checks are coalesced, one at a time.
 */
export class FieldWatcher {
  private readonly deps: FieldWatcherDeps;
  private running: Promise<void> | null = null;
  private again = false;
  /** What still counts from before the newest FIELD_WINDOW messages. */
  private older: { team: string; at: number; messages: PublicTimelineMessage[] } | null = null;
  private status: FieldStatus | null = null;
  private members: FieldMember[] = [];
  /** The evacuations this phone has sounded for. */
  private readonly sounded = new Set<string>();
  /** True at first: an alarm from before a restart may still sound. */
  private sounding = true;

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
      this.older = null;
      this.publish([], []);
      return;
    }
    const { roomId } = main;
    const team = `${main.teamId}:${roomId}`;
    const page = await this.deps.timeline(roomId, undefined, FIELD_WINDOW);
    if (!page.ok) return;
    const members = (await this.deps.members()).map(toFieldMember);
    const now = this.deps.nowSec();
    let older = this.older !== null && this.older.team === team ? this.older : null;
    if (older === null || Math.abs(now - older.at) > FIELD_DEEP_EVERY_SEC) {
      const found: PublicTimelineMessage[] = [];
      let cursor = page.value.nextCursor;
      for (let n = FIELD_WINDOW; cursor !== null && n < FIELD_DEEP_WINDOW; n += FIELD_WINDOW) {
        const more = await this.deps.timeline(roomId, cursor, FIELD_WINDOW);
        if (!more.ok) break;
        found.push(...more.value.messages);
        cursor = more.value.nextCursor;
      }
      // Kept ones may lie further back than the search goes.
      older = { team, at: now, messages: [...found, ...(older?.messages ?? [])] };
    }
    const seen = new Set<string>();
    const all = [...page.value.messages, ...older.messages].filter((m) => {
      if (seen.has(m.entryHashPrefix)) return false;
      seen.add(m.entryHashPrefix);
      return true;
    });
    const status = this.publish(all, members);
    this.older = { ...older, messages: all.filter((m) => stillNeeded(m, status)) };
  }

  private publish(messages: PublicTimelineMessage[], members: FieldMember[]): FieldStatus {
    const now = this.deps.nowSec();
    const status = deriveFieldStatus(messages, members, now);
    this.status = status;
    this.members = members;
    this.deps.onStatus(status, members);
    this.deps.onReminders(fieldReminders(status, members, now, this.deps.online()));
    this.alarm(status, members);
    return status;
  }

  private alarm(status: FieldStatus, members: FieldMember[]): void {
    const alarm = evacuationAlarm(status, members);
    if (alarm === null) {
      if (this.sounding) this.deps.onAlarm(null);
      this.sounding = false;
      return;
    }
    const calls = status.roll?.out?.calls ?? [];
    // A second person who pressed it too is no new alarm.
    const known = calls.some((c) => this.sounded.has(c.id));
    for (const c of calls) this.sounded.add(c.id);
    if (known) return;
    this.sounding = true;
    this.deps.onAlarm(alarm);
  }

  /** The person has seen it and is on the way: quiet, but the question stays open. */
  public silence(): void {
    if (this.sounding) this.deps.onAlarm(null);
    this.sounding = false;
  }

  private async send(signal: FieldSignal): Promise<string | null> {
    const main = await this.deps.main();
    if (main === null) return 'Join a team first.';
    const res = await this.deps.sendText(main.roomId, encodeFieldText(signal, this.deps.nowSec()));
    await this.refresh();
    if (res.ok) return null;
    return res.error.code === 'INVALID_TEXT' ? 'That text is too long.' : res.error.message;
  }

  /** Each resolves null on success, else a message for the user. */
  public startRollCall(): Promise<string | null> {
    if (this.status?.roll?.out)
      return Promise.resolve('“Everybody out” is running. It counts everybody too.');
    return this.send({ kind: 'roll', id: this.deps.randomId() });
  }

  public endRollCall(): Promise<string | null> {
    const roll = this.status?.roll ?? null;
    return roll === null || roll.out !== null
      ? Promise.resolve(null)
      : this.send({ kind: 'rollEnd', id: roll.id });
  }

  /** Sounds on every phone in reach, and later on the others while it runs. */
  public startEvacuation(why: string, meet: string): Promise<string | null> {
    if (this.status?.roll?.out) return Promise.resolve('It is already running.');
    return this.send({ kind: 'out', id: this.deps.randomId(), why, meet });
  }

  /** Leaders end every call, others only their own. */
  public async endEvacuation(): Promise<string | null> {
    const roll = this.status?.roll ?? null;
    if (roll === null || roll.out === null) return null;
    if (!canEndEvacuation(roll, this.members)) return 'Only an admin or supervisor can end it.';
    const self = this.members.find((m) => m.isSelf);
    let error: string | null = null;
    for (const c of roll.out.calls) {
      if (self?.leads !== true && c.peer !== self?.peerIdHex.toLowerCase()) continue;
      error = (await this.send({ kind: 'outEnd', id: c.id })) ?? error;
    }
    return error;
  }

  public checkIn(state: CheckInState): Promise<string | null> {
    const rollId = state === 'off' ? null : (this.status?.roll?.id ?? null);
    return this.send({ kind: 'checkIn', state, rollId });
  }

  public publishSite(site: SiteInfo): Promise<string | null> {
    return this.send({ kind: 'site', site });
  }

  private ownTrip() {
    return this.status?.trips.find((t) => t.isSelf) ?? null;
  }

  /** Leaves until `backAt` (seconds). A trip that is still open is replaced. */
  public startTrip(place: string, people: number, backAt: number): Promise<string | null> {
    return this.send({ kind: 'trip', id: this.deps.randomId(), place, people, backAt });
  }

  /** More time for the own trip, counted from now when it is already late. */
  public extendTrip(minutes: number): Promise<string | null> {
    const t = this.ownTrip();
    if (t === null) return Promise.resolve(null);
    const backAt = Math.max(t.backAt, this.deps.nowSec()) + minutes * 60;
    return this.send({ kind: 'trip', id: t.id, place: t.place, people: t.people, backAt });
  }

  /** Ends the own trip, or as a leader someone else's. */
  public endTrip(id?: string): Promise<string | null> {
    const t = id === undefined ? this.ownTrip() : this.status?.trips.find((x) => x.id === id);
    if (t === undefined || t === null) return Promise.resolve(null);
    return this.send(
      t.isSelf
        ? { kind: 'tripEnd', id: t.id, own: true }
        : { kind: 'tripEnd', id: t.id, own: false, who: t.name }
    );
  }

  /** Warns the team (ADR-065). An empty place means the whole site. */
  public reportDanger(what: string, place: string, level: DangerLevel): Promise<string | null> {
    if (what.trim() === '') return Promise.resolve('Say what is dangerous.');
    return this.send({ kind: 'danger', id: this.deps.randomId(), what, place, level });
  }

  /** The danger is over. Other phones accept it from the reporter and from leaders. */
  public endDanger(id: string): Promise<string | null> {
    const d = this.status?.dangers.find((x) => x.id === id);
    if (d === undefined) return Promise.resolve(null);
    return this.send({ kind: 'dangerEnd', id, text: dangerText(d) });
  }

  /** Asks the team for something (ADR-067). A choice of a person counts only from leaders. */
  public async askJob(
    what: string,
    place: string,
    urgent: boolean,
    forPeer: string | null
  ): Promise<string | null> {
    if (what.trim() === '') return 'Say what needs doing.';
    const members = forPeer === null ? [] : (await this.deps.members()).map(toFieldMember);
    const chosen = members.find((m) => m.peerIdHex === forPeer);
    if (forPeer !== null && chosen === undefined) return 'That person is not in the team any more.';
    return this.send({
      kind: 'job',
      id: this.deps.randomId(),
      what,
      place,
      urgent,
      forPeer,
      forName: chosen?.name,
    });
  }

  /** "I do it", "I cannot", "Done" or "Not needed". Other phones check who may say what. */
  public moveJob(id: string, move: JobMove): Promise<string | null> {
    const j = this.status?.jobs.find((x) => x.id === id);
    if (j === undefined) return Promise.resolve('That job is already closed.');
    return this.send({ kind: 'jobMove', id, move, text: jobText(j) });
  }

  /** Writes a casualty card (ADR-070). `minutesAgo`: when it happened. */
  public reportHurt(
    card: { what: string; place: string; who: string; injuries: string; minutesAgo: number },
    check: HurtCheck
  ): Promise<string | null> {
    if (card.what.trim() === '') return Promise.resolve('Say what happened.');
    return this.send({
      kind: 'hurt',
      id: this.deps.randomId(),
      at: this.deps.nowSec() - card.minutesAgo * 60,
      what: card.what,
      place: card.place,
      who: card.who,
      injuries: card.injuries,
      check,
    });
  }

  /** Adds how the person is now and what was done. Anyone can. */
  public checkHurt(id: string, check: HurtCheck): Promise<string | null> {
    const c = this.status?.hurt.find((x) => x.id === id);
    if (c === undefined) return Promise.resolve('That card is already closed.');
    if (
      check.awake === null &&
      check.breathing === null &&
      check.seen.trim() === '' &&
      check.did.trim() === ''
    )
      return Promise.resolve('Say how the person is, or what you did.');
    return this.send({ kind: 'hurtCheck', id, check, text: casualtyText(c) });
  }

  /** The ambulance has them, or they need no more help. */
  public closeHurt(id: string, how: HurtEnd): Promise<string | null> {
    const c = this.status?.hurt.find((x) => x.id === id);
    if (c === undefined) return Promise.resolve('That card is already closed.');
    return this.send({ kind: 'hurtEnd', id, how, text: casualtyText(c) });
  }

  /**
   * Says how much is left of something (ADR-074). Without an id it is new, unless somebody already
   * wrote it down for that place.
   */
  public saveSupply(
    id: string | null,
    item: { what: string; place: string; amount: string; level: SupplyLevel }
  ): Promise<string | null> {
    if (item.what.trim() === '') return Promise.resolve('Say what it is.');
    const supplies = this.status?.supplies ?? [];
    const known =
      id === null ? sameSupply(supplies, item.what, item.place) : supplies.find((s) => s.id === id);
    if (id !== null && known === undefined)
      return Promise.resolve('Somebody took that off the list.');
    return this.send({
      kind: 'stock',
      id: known?.id ?? this.deps.randomId(),
      ...item,
      after: known?.order ?? 0,
    });
  }

  /** The team does not have or need it any more. */
  public removeSupply(id: string): Promise<string | null> {
    const s = this.status?.supplies.find((x) => x.id === id);
    if (s === undefined) return Promise.resolve(null);
    const { what, place, amount, order } = s;
    return this.send({ kind: 'stock', id, level: 'gone', what, place, amount, after: order });
  }

  /** Puts "Bring more" on the job board, once. */
  public askForSupply(id: string): Promise<string | null> {
    const s = this.status?.supplies.find((x) => x.id === id);
    if (s === undefined) return Promise.resolve('Somebody took that off the list.');
    if (moreJob(this.status?.jobs ?? [], s) !== undefined)
      return Promise.resolve('Somebody asked for that already.');
    return this.askJob(moreJobText(s), s.place, s.level === 'out', null);
  }

  /** What happened in the last hours, as plain text (ADR-065). Null without a team. */
  public async report(hours: number, note: string): Promise<string | null> {
    await this.refresh();
    const main = await this.deps.main();
    if (main === null || this.status === null) return null;
    const nowSec = this.deps.nowSec();
    const fromSec = nowSec - hours * 3600;
    const messages: PublicTimelineMessage[] = [];
    let cursor: PublicTimelinePage['nextCursor'] | undefined;
    let cut = false;
    for (;;) {
      const page = await this.deps.timeline(main.roomId, cursor, FIELD_WINDOW);
      if (!page.ok) throw new Error('Messages could not be read');
      messages.push(...page.value.messages);
      const last = page.value.messages.at(-1);
      const next = page.value.nextCursor;
      if (next === null || last === undefined || last.claimedAt < fromSec) break;
      if (messages.length >= FIELD_DEEP_WINDOW) {
        cut = true;
        break;
      }
      cursor = next;
    }
    const members = (await this.deps.members()).map(toFieldMember);
    return shiftReport({ messages, members, status: this.status, fromSec, nowSec, note, cut });
  }
}
