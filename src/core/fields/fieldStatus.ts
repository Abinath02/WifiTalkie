import { EMPTY_CASUALTIES, deriveCasualties, openCasualties, type Casualty } from './casualties';
import { EMPTY_DANGERS, deriveDangers, openDangers, type Danger } from './dangers';
import { EMPTY_JOBS, deriveJobs, openJobs, type Job } from './jobs';
import { EMPTY_SUPPLIES, deriveSupplies, type Supply } from './supplies';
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

/** "Everybody out" (ADR-071). Two people may have pressed at the same time. */
export interface Evacuation {
  why: string;
  meet: string;
  /** Who called it, lower-case peer ids, the first call first. */
  calls: readonly { id: string; peer: string }[];
}

export interface RollCall {
  id: string;
  /** Not null: this is no drill of names, everybody leaves now. */
  out: Evacuation | null;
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
  /** What the team has and what runs low (ADR-074). */
  supplies: readonly Supply[];
}

export const EMPTY_FIELD_STATUS: FieldStatus = {
  roll: null,
  lastCheckIn: new Map(),
  site: null,
  trips: EMPTY_TRIPS,
  dangers: EMPTY_DANGERS,
  jobs: EMPTY_JOBS,
  hurt: EMPTY_CASUALTIES,
  supplies: EMPTY_SUPPLIES,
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
  const team = new Set(members.map((m) => m.peerIdHex.toLowerCase()));
  const ended = new Set<string>();
  const outs: { m: FieldMessageLike; s: Extract<FieldSignal, { kind: 'out' }> }[] = [];
  const outEnds: { id: string; by: string }[] = [];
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
    if (s.kind === 'out') {
      // Like a fire alarm: anybody in the team may press it.
      if (team.has(m.authorPeerId.toLowerCase())) outs.push({ m, s });
      continue;
    }
    if (s.kind === 'outEnd') {
      outEnds.push({ id: s.id, by: m.authorPeerId.toLowerCase() });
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
  const calls = outs
    .filter(({ m, s }) => {
      if (nowSec - m.claimedAt > ROLL_MAX_AGE_SEC) return false;
      const caller = m.authorPeerId.toLowerCase();
      return !outEnds.some((e) => e.id === s.id && (e.by === caller || leaders.has(e.by)));
    })
    .sort((a, b) => a.m.claimedAt - b.m.claimedAt || a.s.id.localeCompare(b.s.id));
  // It goes before a roll call, whichever is newer.
  const out = calls.length === 0 ? null : calls[0];
  const rollIds = new Set(
    out !== null ? calls.map((c) => c.s.id) : active !== null ? [active.id] : []
  );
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
  // Whoever starts a roll call is clearly there. Whoever says "everybody out" may still be inside.
  if (active !== null) {
    keepNewest(last, active.m, 'ok');
    if (out === null) keepNewest(answers, active.m, 'ok');
  }
  for (const m of backs) keepNewest(last, m, 'ok');
  for (const { m, s } of checkIns) {
    keepNewest(last, m, s.state);
    // Leaving is no answer to "is everybody safe?".
    if (s.rollId !== null && rollIds.has(s.rollId) && s.state !== 'off')
      keepNewest(answers, m, s.state);
  }
  const toCheckIns = (map: Map<string, FieldMessageLike & { state: CheckInState }>) =>
    new Map(Array.from(map, ([k, v]) => [k, { state: v.state, at: v.claimedAt }] as const));

  const by = (m: FieldMessageLike) => m.authorName ?? m.authorPeerId.slice(0, 8);
  return {
    roll:
      out !== null
        ? {
            id: out.s.id,
            out: {
              // The later call may know more.
              why: calls.find((c) => c.s.why !== '')?.s.why ?? '',
              meet: calls.find((c) => c.s.meet !== '')?.s.meet ?? '',
              calls: calls.map((c) => ({ id: c.s.id, peer: c.m.authorPeerId.toLowerCase() })),
            },
            startedBy: by(out.m),
            startedAt: out.m.claimedAt,
            answers: toCheckIns(answers),
          }
        : active === null
          ? null
          : {
              id: active.id,
              out: null,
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
    supplies: deriveSupplies(messages, members),
  };
}

export type HeadcountState = 'ok' | 'help' | 'missing' | 'late' | 'none' | 'off';

export interface HeadcountRow {
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  state: HeadcountState;
  at: number | null;
  /** While everybody must get out: where a person without an answer went, from the in/out board. */
  place?: string;
  people?: number;
  /** Without an answer, but was off duty: probably not here. */
  wasOff?: boolean;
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
    const row = {
      peerIdHex: m.peerIdHex,
      name: m.name,
      isSelf: m.isSelf,
      state,
      at: c?.at ?? null,
    };
    const calls = status.roll?.out?.calls;
    if (state !== 'missing' || calls === undefined) return row;
    const trip = status.trips.find((t) => t.peerIdHex.toLowerCase() === key);
    return trip === undefined
      ? {
          ...row,
          // Whoever called it is here, whatever they said before.
          wasOff:
            status.lastCheckIn.get(key)?.state === 'off' && !calls.some((x) => x.peer === key),
        }
      : { ...row, place: trip.place, people: trip.people };
  });
  rows.sort(
    (a, b) =>
      ORDER[a.state] - ORDER[b.state] ||
      Number(a.wasOff === true) - Number(b.wasOff === true) ||
      a.name.localeCompare(b.name)
  );
  return {
    rows,
    ok: rows.filter((r) => r.state === 'ok').length,
    help: rows.filter((r) => r.state === 'help').length,
    open: rows.filter((r) => r.state === 'missing' || r.state === 'late').length,
    off: rows.filter((r) => r.state === 'off').length,
  };
}
