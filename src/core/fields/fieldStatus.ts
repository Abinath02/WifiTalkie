import { EMPTY_CASUALTIES, deriveCasualties, openCasualties, type Casualty } from './casualties';
import { EMPTY_DANGERS, deriveDangers, openDangers, type Danger } from './dangers';
import { EMPTY_JOBS, deriveJobs, openJobs, type Job } from './jobs';
import { EMPTY_TRIPS, deriveTrips, type Trip } from './trips';
import { parseFieldText, type CheckInState, type FieldSignal, type SiteInfo } from './fieldText';

/** A roll call nobody ended is over after this time. */
export const ROLL_MAX_AGE_SEC = 12 * 60 * 60;

export interface FieldMessageLike {
  authorPeerId: string;
  authorName: string | null;
  seq: number;
  claimedAt: number;
  text: string;
}

export interface FieldMember {
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  /** Admin or supervisor: may start a roll call and write the site info. */
  leads: boolean;
}

export interface CheckIn {
  state: CheckInState;
  at: number;
}

export interface RollCall {
  id: string;
  startedBy: string;
  startedAt: number;
  answers: ReadonlyMap<string, CheckIn>;
}

export interface SiteRecord {
  site: SiteInfo;
  by: string;
  at: number;
}

export interface FieldStatus {
  roll: RollCall | null;
  lastCheckIn: ReadonlyMap<string, CheckIn>;
  site: SiteRecord | null;
  /** Who is out (ADR-063). */
  trips: readonly Trip[];
  /** What is dangerous now (ADR-065). */
  dangers: readonly Danger[];
  /** What needs doing (ADR-067). */
  jobs: readonly Job[];
  /** Who is hurt and not handed over yet (ADR-070). */
  hurt: readonly Casualty[];
}

export const EMPTY_FIELD_STATUS: FieldStatus = {
  roll: null,
  lastCheckIn: new Map(),
  site: null,
  trips: EMPTY_TRIPS,
  dangers: EMPTY_DANGERS,
  jobs: EMPTY_JOBS,
  hurt: EMPTY_CASUALTIES,
};

function newerThan(a: FieldMessageLike, b: FieldMessageLike): boolean {
  return a.claimedAt !== b.claimedAt ? a.claimedAt > b.claimedAt : a.seq > b.seq;
}

/**
 * Roll call, check-ins and site info from the chat log. Only a leader's roll call and site info
 * count; the log is signed, so the author cannot be faked. The newest one wins.
 */
export function deriveFieldStatus(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[],
  nowSec: number
): FieldStatus {
  const leaders = new Set(members.filter((m) => m.leads).map((m) => m.peerIdHex.toLowerCase()));
  const ended = new Set<string>();
  const checkIns: { m: FieldMessageLike; s: Extract<FieldSignal, { kind: 'checkIn' }> }[] = [];
  const backs: FieldMessageLike[] = [];
  let roll: { m: FieldMessageLike; id: string } | null = null;
  let site: { m: FieldMessageLike; info: SiteInfo } | null = null;

  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s === null) continue;
    if (s.kind === 'checkIn') {
      checkIns.push({ m, s });
      continue;
    }
    if (s.kind === 'tripEnd') {
      // Whoever ends the own trip has checked in. A leader's word for someone else is not that.
      if (s.own) backs.push(m);
      continue;
    }
    // The other derive functions read the others.
    if (s.kind !== 'roll' && s.kind !== 'rollEnd' && s.kind !== 'site') continue;
    if (!leaders.has(m.authorPeerId.toLowerCase())) continue;
    if (s.kind === 'rollEnd') ended.add(s.id);
    else if (s.kind === 'roll') {
      if (roll === null || newerThan(m, roll.m)) roll = { m, id: s.id };
    } else if (site === null || newerThan(m, site.m)) site = { m, info: s.site };
  }

  const active =
    roll !== null && !ended.has(roll.id) && nowSec - roll.m.claimedAt <= ROLL_MAX_AGE_SEC
      ? roll
      : null;
  const last = new Map<string, FieldMessageLike & { state: CheckInState }>();
  const answers = new Map<string, FieldMessageLike & { state: CheckInState }>();
  const keepNewest = (
    map: Map<string, FieldMessageLike & { state: CheckInState }>,
    m: FieldMessageLike,
    state: CheckInState
  ) => {
    const key = m.authorPeerId.toLowerCase();
    const prev = map.get(key);
    if (prev === undefined || newerThan(m, prev)) map.set(key, { ...m, state });
  };
  // Whoever starts a roll call is clearly there.
  if (active !== null) {
    keepNewest(last, active.m, 'ok');
    keepNewest(answers, active.m, 'ok');
  }
  for (const m of backs) keepNewest(last, m, 'ok');
  for (const { m, s } of checkIns) {
    keepNewest(last, m, s.state);
    // Leaving is no answer to "is everybody safe?".
    if (active !== null && s.rollId === active.id && s.state !== 'off')
      keepNewest(answers, m, s.state);
  }
  const toCheckIns = (map: Map<string, FieldMessageLike & { state: CheckInState }>) =>
    new Map(Array.from(map, ([k, v]) => [k, { state: v.state, at: v.claimedAt }] as const));

  return {
    roll:
      active === null
        ? null
        : {
            id: active.id,
            startedBy: active.m.authorName ?? active.m.authorPeerId.slice(0, 8),
            startedAt: active.m.claimedAt,
            answers: toCheckIns(answers),
          },
    lastCheckIn: toCheckIns(last),
    site:
      site === null
        ? null
        : {
            site: site.info,
            by: site.m.authorName ?? site.m.authorPeerId.slice(0, 8),
            at: site.m.claimedAt,
          },
    trips: deriveTrips(messages, members, nowSec),
    dangers: openDangers(deriveDangers(messages, members)),
    jobs: openJobs(deriveJobs(messages, members)),
    hurt: openCasualties(deriveCasualties(messages, members)),
  };
}

export type HeadcountState = 'ok' | 'help' | 'missing' | 'late' | 'none' | 'off';

export interface HeadcountRow {
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  state: HeadcountState;
  at: number | null;
}

export interface Headcount {
  rows: HeadcountRow[];
  ok: number;
  help: number;
  /** Not answered (roll call) or over the check-in time. */
  open: number;
  /** Said that their shift is over; not asked during a roll call. */
  off: number;
}

const ORDER: Record<HeadcountState, number> = {
  help: 0,
  missing: 1,
  late: 2,
  none: 3,
  ok: 4,
  off: 5,
};

/**
 * One row per member, the ones to worry about first. During a roll call only answers to it count;
 * otherwise the last check-in counts, and it is late after the interval (0 = no interval).
 */
export function deriveHeadcount(
  status: FieldStatus,
  members: readonly FieldMember[],
  checkInMin: number,
  nowSec: number
): Headcount {
  const rows = members.map((m): HeadcountRow => {
    const key = m.peerIdHex.toLowerCase();
    const c = (status.roll !== null ? status.roll.answers : status.lastCheckIn).get(key);
    let state: HeadcountState;
    if (c === undefined)
      state = status.roll !== null ? 'missing' : checkInMin > 0 ? 'late' : 'none';
    else if (c.state !== 'ok') state = c.state;
    else if (status.roll === null && checkInMin > 0 && nowSec - c.at > checkInMin * 60)
      state = 'late';
    else state = 'ok';
    return { peerIdHex: m.peerIdHex, name: m.name, isSelf: m.isSelf, state, at: c?.at ?? null };
  });
  rows.sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.name.localeCompare(b.name));
  return {
    rows,
    ok: rows.filter((r) => r.state === 'ok').length,
    help: rows.filter((r) => r.state === 'help').length,
    open: rows.filter((r) => r.state === 'missing' || r.state === 'late').length,
    off: rows.filter((r) => r.state === 'off').length,
  };
}
