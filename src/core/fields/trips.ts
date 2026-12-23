/**
 * In/out board (ADR-063): who went where, with how many people, and when they want to be back.
 * Mines call it a tag board, boats a float plan, hikers a trip plan. Trips are chat entries like
 * the roll call, so they are signed and reach phones that were offline.
 */
import { formatClock, parseFieldText } from './fieldText';
import type { FieldMember, FieldMessageLike } from './fieldStatus';
import type { FieldId } from './types';

/** A trip nobody closed leaves the board this long after its return time. */
export const TRIP_KEEP_SEC = 7 * 24 * 60 * 60;
/** Leaders are told this long after the return time, so that a short delay is no alarm. */
export const TRIP_GRACE_SEC = 10 * 60;
/** What the phone keeps scheduled at most, earliest first. */
export const REMINDERS_MAX = 32;

export interface Trip {
  id: string;
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  place: string;
  people: number;
  startedAt: number;
  backAt: number;
}

export interface TripBoard {
  /** Late ones first, then by return time. */
  trips: Trip[];
  /** Everybody out, with the people who have no phone. */
  people: number;
  late: number;
}

export const EMPTY_TRIPS: readonly Trip[] = [];

/**
 * The open trips. A person has one at a time: the newest counts. It ends when that person or a
 * leader says so. The same id again means a new return time.
 */
export function deriveTrips(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[],
  nowSec: number
): Trip[] {
  const byId = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m]));
  const newest = new Map<string, { m: FieldMessageLike; id: string; trip: Trip }>();
  const started = new Map<string, number>();
  /** Trip id -> who ended it. */
  const ended = new Map<string, Set<string>>();

  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s === null) continue;
    const author = m.authorPeerId.toLowerCase();
    if (s.kind === 'tripEnd') {
      const by = ended.get(s.id) ?? new Set<string>();
      ended.set(s.id, by.add(author));
    } else if (s.kind === 'trip') {
      const key = `${author}:${s.id}`;
      started.set(key, Math.min(started.get(key) ?? m.claimedAt, m.claimedAt));
      const prev = newest.get(author);
      // One author's entries are numbered, so a wrong clock does not matter here.
      if (prev !== undefined && prev.m.seq >= m.seq) continue;
      const member = byId.get(author);
      newest.set(author, {
        m,
        id: s.id,
        trip: {
          id: s.id,
          peerIdHex: m.authorPeerId,
          name: member?.name ?? m.authorName ?? m.authorPeerId.slice(0, 8),
          isSelf: member?.isSelf === true,
          place: s.place,
          people: s.people,
          startedAt: m.claimedAt,
          backAt: s.backAt,
        },
      });
    }
  }

  const open: Trip[] = [];
  for (const [author, { id, trip }] of newest) {
    const enders = Array.from(ended.get(id) ?? []);
    if (enders.some((e) => e === author || byId.get(e)?.leads === true)) continue;
    if (nowSec > trip.backAt + TRIP_KEEP_SEC) continue;
    open.push({ ...trip, startedAt: started.get(`${author}:${id}`) ?? trip.startedAt });
  }
  return open.sort((a, b) => a.backAt - b.backAt || a.name.localeCompare(b.name));
}

export function isLate(trip: Trip, nowSec: number): boolean {
  return nowSec > trip.backAt;
}

/** The trips come sorted by return time, so the late ones are already first. */
export function tripBoard(trips: readonly Trip[], nowSec: number): TripBoard {
  return {
    trips: [...trips],
    people: trips.reduce((n, t) => n + t.people, 0),
    late: trips.filter((t) => isLate(t, nowSec)).length,
  };
}

/** A notification the phone shows at a time, also when the app sleeps. */
export interface Reminder {
  /** Changes with the time, so a longer trip gets a new one. */
  id: string;
  atMs: number;
  title: string;
  text: string;
}

/** Own trip: at the return time. Other people's: for leaders, after the grace time. */
export function tripReminders(trips: readonly Trip[], selfLeads: boolean): Reminder[] {
  const out: Reminder[] = [];
  for (const t of trips) {
    const from = t.place ? ` from ${t.place}` : '';
    if (t.isSelf) {
      out.push({
        id: `trip:${t.id}:${t.backAt}`,
        atMs: t.backAt * 1000,
        title: 'Are you back?',
        text: `You planned to be back${from} now. Open WifiTalkie to say so, or to take more time.`,
      });
    } else if (selfLeads) {
      const group = t.people > 1 ? ` ${t.people} people.` : '';
      out.push({
        id: `trip:${t.id}:${t.backAt}`,
        atMs: (t.backAt + TRIP_GRACE_SEC) * 1000,
        title: `${t.name} is late`,
        text: `Expected back${from} at ${formatClock(t.backAt, t.startedAt)}.${group} Call them.`,
      });
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs).slice(0, REMINDERS_MAX);
}

/** The words of a field for the same board. */
export interface TripWords {
  title: string;
  go: string;
  back: string;
  placeHint: string;
  /** Usual length in minutes; one of TRIP_MINUTES. */
  minutes: number;
}

export const TRIP_MINUTES: readonly number[] = [30, 60, 120, 240, 480, 720, 1440, 2880];

export const TRIP_WORDS: Record<FieldId, TripWords> = {
  mine: {
    title: 'Who is below',
    go: 'Going down',
    back: "I'm up",
    placeHint: 'Level or working place',
    minutes: 480,
  },
  construction: {
    title: 'Who is in a risk area',
    go: 'Going in',
    back: "I'm out",
    placeHint: 'Trench, tank, roof or floor',
    minutes: 60,
  },
  forest: {
    title: 'Who is out',
    go: 'Leaving camp',
    back: 'Back in camp',
    placeHint: 'Path, area or river',
    minutes: 240,
  },
  mountain: {
    title: 'Who is on the mountain',
    go: 'Leaving camp',
    back: 'Back in camp',
    placeHint: 'Route and turning point',
    minutes: 480,
  },
  polar: {
    title: 'Who is off the base',
    go: 'Leaving the base',
    back: 'Back at the base',
    placeHint: 'Route or flag line',
    minutes: 120,
  },
  desert: {
    title: 'Who is out',
    go: 'Leaving',
    back: "I'm back",
    placeHint: 'Track, well or waypoint',
    minutes: 240,
  },
  sea: {
    title: 'Who is out at sea',
    go: 'Casting off',
    back: 'Back in harbour',
    placeHint: 'Boat and area',
    minutes: 480,
  },
  rescue: {
    title: 'Teams inside',
    go: 'Going in',
    back: 'We are out',
    placeHint: 'Building, sector or street',
    minutes: 30,
  },
  event: {
    title: 'Who is on a round',
    go: 'Starting a round',
    back: 'Round done',
    placeHint: 'Gate, hall or area',
    minutes: 60,
  },
  factory: {
    title: 'Who is in a risk area',
    go: 'Going in',
    back: "I'm out",
    placeHint: 'Tank, cold store or machine',
    minutes: 30,
  },
  farm: {
    title: 'Who is in the fields',
    go: 'Going out',
    back: "I'm back",
    placeHint: 'Field, block or shed',
    minutes: 240,
  },
  general: {
    title: 'Who is out',
    go: 'Going out',
    back: "I'm back",
    placeHint: 'Where to',
    minutes: 120,
  },
};
