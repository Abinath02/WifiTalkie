/**
 * Danger board (ADR-065): what is dangerous, where, and whether people must keep out. Chat entries
 * like trips, so they are signed and reach phones that were offline.
 */
import type { FieldMember, FieldMessageLike } from './fieldStatus';
import { parseFieldText, type DangerLevel } from './fieldText';
import type { Trip } from './trips';
import type { FieldId } from './types';

export interface Danger {
  id: string;
  peerIdHex: string;
  /** Who reported it. */
  name: string;
  isSelf: boolean;
  what: string;
  /** Empty: the whole site. */
  place: string;
  level: DangerLevel;
  at: number;
  /** Who said that it is over, null while it is open. */
  fixed: { by: string; at: number } | null;
}

export const EMPTY_DANGERS: readonly Danger[] = [];

/**
 * Every danger in the messages, fixed ones too. Only the reporter or a leader can close one, so
 * that nobody opens a place that a leader has closed.
 */
export function deriveDangers(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[]
): Danger[] {
  const byId = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m]));
  const nameOf = (m: FieldMessageLike) =>
    byId.get(m.authorPeerId.toLowerCase())?.name ?? m.authorName ?? m.authorPeerId.slice(0, 8);
  const found = new Map<string, { danger: Danger; seq: number }>();
  const ends = new Map<string, FieldMessageLike[]>();

  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s === null) continue;
    if (s.kind === 'dangerEnd') {
      ends.set(s.id, [...(ends.get(s.id) ?? []), m]);
    } else if (s.kind === 'danger') {
      // The id belongs to its author: nobody can replace someone else's report.
      const author = m.authorPeerId.toLowerCase();
      const key = `${author}:${s.id}`;
      const prev = found.get(key);
      if (prev !== undefined && prev.seq >= m.seq) continue;
      const danger: Danger = {
        id: s.id,
        peerIdHex: m.authorPeerId,
        name: nameOf(m),
        isSelf: byId.get(author)?.isSelf === true,
        what: s.what,
        place: s.place,
        level: s.level,
        at: m.claimedAt,
        fixed: null,
      };
      found.set(key, { danger, seq: m.seq });
    }
  }

  return Array.from(found.values(), ({ danger }) => {
    const reporter = danger.peerIdHex.toLowerCase();
    const end = (ends.get(danger.id) ?? [])
      .filter((m) => {
        const by = m.authorPeerId.toLowerCase();
        return by === reporter || byId.get(by)?.leads === true;
      })
      .sort((a, b) => a.claimedAt - b.claimedAt)[0];
    return end === undefined
      ? danger
      : { ...danger, fixed: { by: nameOf(end), at: end.claimedAt } };
  });
}

/** The open ones: "keep out" first, then the newest. */
export function openDangers(all: readonly Danger[]): Danger[] {
  return all
    .filter((d) => d.fixed === null)
    .sort(
      (a, b) =>
        Number(b.level === 'stop') - Number(a.level === 'stop') ||
        b.at - a.at ||
        a.what.localeCompare(b.what)
    );
}

function words(place: string): string {
  return ` ${place
    .toLowerCase()
    .split(/[\s.,;:/\\()_#-]+/)
    .filter((w) => w.length > 0)
    .join(' ')} `;
}

/**
 * Do two places that people typed mean the same area? Whole words: "Level 3" is in "level 3,
 * north", but not in "Level 30". A different spelling is not found; the board shows all dangers.
 */
export function samePlace(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  return x.trim() !== '' && y.trim() !== '' && (x.includes(y) || y.includes(x));
}

/** Open dangers for someone at `place`, those of the whole site too. */
export function dangersAt(dangers: readonly Danger[], place: string): Danger[] {
  return dangers.filter((d) => d.place === '' || samePlace(d.place, place));
}

/** "Keep out" at exactly this place, without those of the whole site. */
export function keepOutAt(dangers: readonly Danger[], place: string): Danger[] {
  return dangers.filter((d) => d.level === 'stop' && samePlace(d.place, place));
}

/** Who went to the place of a danger. Nobody for the whole site: that is everyone. */
export function tripsAt(trips: readonly Trip[], danger: Danger): Trip[] {
  return trips.filter((t) => samePlace(t.place, danger.place));
}

/** "Gas smell · Shaft 2" */
export function dangerText(d: { what: string; place: string }): string {
  return `${d.what} · ${d.place || 'whole site'}`;
}

/** Usual dangers of a field, to tap instead of typing. General knowledge, no complete list. */
export const DANGER_WORDS: Record<FieldId, readonly string[]> = {
  mine: ['Loose rock', 'Gas', 'Water coming in', 'Bad air', 'Blasting', 'Broken support'],
  construction: [
    'Open edge',
    'Unsafe scaffold',
    'Trench not supported',
    'Load overhead',
    'Live cable',
    'Loose material above',
  ],
  forest: ['Falling tree or branch', 'Wild animal', 'River is high', 'Fire or smoke', 'Wasps'],
  mountain: ['Rockfall', 'Avalanche danger', 'Bad snow bridge', 'Fixed rope damaged', 'Ice'],
  polar: ['Crevasse', 'Thin ice', 'Whiteout', 'Polar bear', 'Flag line broken'],
  desert: ['Soft sand', 'Sandstorm', 'Flood in the valley', 'Mines or old explosives', 'Fuel leak'],
  sea: [
    'Slippery deck',
    'Rope under load',
    'Water in the boat',
    'Gas or fuel smell',
    'Bad weather',
  ],
  rescue: [
    'Building may collapse',
    'Gas smell',
    'Live cable',
    'Deep or fast water',
    'Chemicals',
    'Fire or smoke',
  ],
  event: [
    'Crowd too dense',
    'Exit blocked',
    'Fire or smoke',
    'Aggressive person',
    'Loose structure',
  ],
  factory: [
    'Guard missing',
    'Spill on the floor',
    'Forklift traffic',
    'Live cable',
    'Gas or fumes',
  ],
  farm: [
    'Sprayed field',
    'Bull or loose animal',
    'Slurry or silo gas',
    'Snake',
    'Live cable',
    'Steep ground',
  ],
  general: ['Slippery', 'Fire or smoke', 'Live cable', 'Road blocked', 'Animal'],
};
