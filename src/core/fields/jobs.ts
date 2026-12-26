/**
 * Job board (ADR-067): what needs doing, where, and who is on it. Chat entries like trips and
 * dangers, so they are signed and reach phones that were offline.
 */
import type { FieldMember, FieldMessageLike } from './fieldStatus';
import { parseFieldText, type JobMove } from './fieldText';
import type { FieldId } from './types';

export interface JobPerson {
  peerIdHex: string;
  name: string;
  isSelf: boolean;
}

export interface Job {
  id: string;
  /** Who asked. */
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  what: string;
  /** May be empty. */
  place: string;
  urgent: boolean;
  /** The person a leader chose, null when anybody can do it. */
  forPerson: JobPerson | null;
  at: number;
  /** Who said "I do it", the first one first. */
  doers: JobPerson[];
  /** Lower-case peer ids of those who said that they cannot. */
  cannot: string[];
  /** Null while it is open. `done` is false when it was not needed any more. */
  closed: { by: string; at: number; done: boolean } | null;
}

export const EMPTY_JOBS: readonly Job[] = [];

/**
 * Every job in the messages, closed ones too. Several people may do one job: two phones that were
 * offline can both say "I do it", and then both names show. The asker, a leader, the chosen person
 * and whoever took it can say that it is done; only the asker and leaders that nobody needs it.
 */
export function deriveJobs(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[]
): Job[] {
  const byId = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m]));
  const nameOf = (m: FieldMessageLike) =>
    byId.get(m.authorPeerId.toLowerCase())?.name ?? m.authorName ?? m.authorPeerId.slice(0, 8);
  const found = new Map<string, { job: Job; seq: number }>();
  const moves = new Map<string, { m: FieldMessageLike; move: JobMove }[]>();

  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s === null) continue;
    if (s.kind === 'jobMove') {
      moves.set(s.id, [...(moves.get(s.id) ?? []), { m, move: s.move }]);
    } else if (s.kind === 'job') {
      // The id belongs to its author: nobody can replace the job of someone else.
      const author = m.authorPeerId.toLowerCase();
      const key = `${author}:${s.id}`;
      const prev = found.get(key);
      if (prev !== undefined && prev.seq >= m.seq) continue;
      // Only a leader can choose a person. Someone who left the team is nobody's choice any more.
      const chosen =
        s.forPeer !== null && byId.get(author)?.leads === true ? byId.get(s.forPeer) : undefined;
      const job: Job = {
        id: s.id,
        peerIdHex: m.authorPeerId,
        name: nameOf(m),
        isSelf: byId.get(author)?.isSelf === true,
        what: s.what,
        place: s.place,
        urgent: s.urgent,
        forPerson:
          chosen === undefined
            ? null
            : { peerIdHex: chosen.peerIdHex, name: chosen.name, isSelf: chosen.isSelf },
        at: m.claimedAt,
        doers: [],
        cannot: [],
        closed: null,
      };
      found.set(key, { job, seq: m.seq });
    }
  }

  return Array.from(found.values(), ({ job }) => {
    const mine = moves.get(job.id) ?? [];
    const took = new Set<string>();
    // One author's entries are numbered, so a wrong clock does not matter for "take" and "drop".
    const newest = new Map<string, { m: FieldMessageLike; move: JobMove }>();
    for (const x of mine) {
      if (x.move !== 'take' && x.move !== 'drop') continue;
      const who = x.m.authorPeerId.toLowerCase();
      if (x.move === 'take') took.add(who);
      const prev = newest.get(who);
      if (prev === undefined || x.m.seq > prev.m.seq) newest.set(who, x);
    }
    const doers = Array.from(newest)
      .filter(([, x]) => x.move === 'take')
      .sort(([, a], [, b]) => a.m.claimedAt - b.m.claimedAt)
      .flatMap(([who]) => {
        const p = byId.get(who);
        return p === undefined ? [] : [{ peerIdHex: p.peerIdHex, name: p.name, isSelf: p.isSelf }];
      });
    const cannot = Array.from(newest).flatMap(([who, x]) => (x.move === 'drop' ? [who] : []));
    const asker = job.peerIdHex.toLowerCase();
    const end = mine
      .filter(({ m, move }) => {
        if (move !== 'done' && move !== 'cancel') return false;
        const by = m.authorPeerId.toLowerCase();
        if (by === asker || byId.get(by)?.leads === true) return true;
        return move === 'done' && (took.has(by) || job.forPerson?.peerIdHex.toLowerCase() === by);
      })
      .sort((a, b) => a.m.claimedAt - b.m.claimedAt)[0];
    return {
      ...job,
      doers,
      cannot,
      closed:
        end === undefined
          ? null
          : { by: nameOf(end.m), at: end.m.claimedAt, done: end.move === 'done' },
    };
  });
}

/** The open ones: urgent first, then those that nobody does yet, then the oldest. */
export function openJobs(all: readonly Job[]): Job[] {
  return all
    .filter((j) => j.closed === null)
    .sort(
      (a, b) =>
        Number(b.urgent) - Number(a.urgent) ||
        Number(a.doers.length > 0) - Number(b.doers.length > 0) ||
        a.at - b.at ||
        a.what.localeCompare(b.what)
    );
}

/** The chosen person said that they cannot do it, so anybody may. */
function isFree(j: Job): boolean {
  return j.forPerson === null || j.cannot.includes(j.forPerson.peerIdHex.toLowerCase());
}

/**
 * The job this person should answer now: one a leader chose them for, or an urgent one that nobody
 * does. The jobs come sorted.
 */
export function jobForSelf(jobs: readonly Job[], selfPeerId: string): Job | null {
  const self = selfPeerId.toLowerCase();
  if (self === '') return null;
  return (
    jobs.find(
      (j) =>
        j.closed === null &&
        j.doers.length === 0 &&
        !j.cannot.includes(self) &&
        (j.forPerson?.peerIdHex.toLowerCase() === self ||
          (j.urgent && isFree(j) && j.peerIdHex.toLowerCase() !== self))
    ) ?? null
  );
}

/** "Bring water · Shaft 2" */
export function jobText(j: { what: string; place: string }): string {
  return j.place === '' ? j.what : `${j.what} · ${j.place}`;
}

/** Usual requests of a field, to tap instead of typing. General knowledge, no complete list. */
export const JOB_WORDS: Record<FieldId, readonly string[]> = {
  mine: [
    'Bring water',
    'Bring support material',
    'Check the air',
    'Pump water out',
    'Fetch a tool',
  ],
  construction: [
    'Bring material',
    'Crane needed',
    'Close off the area',
    'Clear the way',
    'Fetch a tool',
  ],
  forest: [
    'Bring water',
    'Fetch firewood',
    'Mark the path',
    'Carry a load',
    'Charge the batteries',
  ],
  mountain: ['Melt snow for water', 'Fix the rope', 'Carry a load', 'Check the weather', 'Cook'],
  polar: [
    'Fuel the generator',
    'Clear the snow',
    'Check the flag line',
    'Melt snow',
    'Warm drinks',
  ],
  desert: [
    'Bring water',
    'Refuel the vehicle',
    'Dig out a vehicle',
    'Set up shade',
    'Fetch a tool',
  ],
  sea: ['Check the bilge', 'Take the lookout', 'Tie up the boat', 'Refuel', 'Clean the deck'],
  rescue: [
    'Stretcher needed',
    'Bring water',
    'More people needed here',
    'Bring lights',
    'Close off the area',
    'Bring blankets',
  ],
  event: ['Open a gate', 'More stewards needed here', 'Bring water', 'Clean up', 'Fix the barrier'],
  factory: [
    'Forklift needed',
    'Bring material',
    'Repair needed',
    'Clean up a spill',
    'Take over here',
  ],
  farm: ['Bring water', 'Move the animals', 'Fix the fence', 'Refuel the tractor', 'Fetch a tool'],
  general: ['Bring water', 'Help carry', 'Fetch something', 'Clean up', 'Pick someone up'],
};
