/**
 * Supplies board (ADR-074): what the team has, where, and what runs low. Chat entries like jobs and
 * dangers, so they are signed and reach phones that were offline.
 */
import type { FieldMember, FieldMessageLike } from './fieldStatus';
import { parseFieldText, type SupplyLevel } from './fieldText';
import type { Job } from './jobs';
import type { FieldId } from './types';

export interface Supply {
  id: string;
  what: string;
  /** May be empty. */
  place: string;
  /** "20 l", "3 boxes", in the words of whoever counted. May be empty. */
  amount: string;
  level: SupplyLevel;
  /** Who said so last, and when. */
  name: string;
  isSelf: boolean;
  at: number;
  /** The newest entry has the highest. */
  order: number;
}

export const EMPTY_SUPPLIES: readonly Supply[] = [];

const LEVEL_ORDER: Record<SupplyLevel, number> = { out: 0, low: 1, ok: 2 };

/**
 * What is on the board: empty ones first, then those that run low. Every entry holds the whole
 * item, so the newest one is enough, and anyone who takes the last bottle can say so.
 */
export function deriveSupplies(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[]
): Supply[] {
  const byId = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m]));
  const newest = new Map<string, { m: FieldMessageLike; order: number; supply: Supply | null }>();
  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s?.kind !== 'stock') continue;
    const order = Math.max(m.claimedAt, s.after + 1);
    const prev = newest.get(s.id);
    if (prev !== undefined && !isNewer({ m, order }, prev)) continue;
    const { id, what, place, amount, level } = s;
    const member = byId.get(m.authorPeerId.toLowerCase());
    newest.set(id, {
      m,
      order,
      supply:
        level === 'gone'
          ? null
          : {
              id,
              what,
              place,
              amount,
              level,
              name: member?.name ?? m.authorName ?? m.authorPeerId.slice(0, 8),
              isSelf: member?.isSelf === true,
              at: m.claimedAt,
              order,
            },
    });
  }
  return Array.from(newest.values())
    .flatMap(({ supply }) => (supply === null ? [] : [supply]))
    .sort(
      (a, b) =>
        LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
        a.what.localeCompare(b.what) ||
        a.place.localeCompare(b.place) ||
        a.id.localeCompare(b.id)
    );
}

/** The same order on every phone, also when two people wrote in the same second. */
function isNewer(
  a: { m: FieldMessageLike; order: number },
  b: { m: FieldMessageLike; order: number }
): boolean {
  if (a.order !== b.order) return a.order > b.order;
  const x = a.m.authorPeerId.toLowerCase();
  const y = b.m.authorPeerId.toLowerCase();
  return x === y ? a.m.seq > b.m.seq : x > y;
}

const plain = (text: string) => text.trim().toLowerCase();

/** The item somebody already wrote down for this place. */
export function sameSupply(
  supplies: readonly Supply[],
  what: string,
  place: string
): Supply | undefined {
  return supplies.find((s) => plain(s.what) === plain(what) && plain(s.place) === plain(place));
}

/** "Water · Base camp" */
export function supplyText(s: { what: string; place: string }): string {
  return s.place === '' ? s.what : `${s.what} · ${s.place}`;
}

/** What the job board says when somebody asks for more. */
export function moreJobText(s: { what: string }): string {
  return `Bring more: ${s.what}`;
}

/** The open job for this item, if somebody asked already. */
export function moreJob(jobs: readonly Job[], s: Supply): Job | undefined {
  return jobs.find(
    (j) => plain(j.what) === plain(moreJobText(s)) && plain(j.place) === plain(s.place)
  );
}

/** Usual supplies of a field, to tap instead of typing. General knowledge, no complete list. */
export const SUPPLY_WORDS: Record<FieldId, readonly string[]> = {
  mine: ['Water', 'First aid kit', 'Lamp batteries', 'Self-rescuers', 'Support material'],
  construction: ['Water', 'First aid kit', 'Gloves', 'Cement', 'Fuel', 'Barrier tape'],
  forest: ['Water', 'Food', 'First aid kit', 'Batteries', 'Firewood', 'Water filter'],
  mountain: ['Food', 'Gas', 'First aid kit', 'Oxygen', 'Rope', 'Batteries'],
  polar: ['Fuel', 'Food', 'First aid kit', 'Batteries', 'Heat packs', 'Flags'],
  desert: ['Water', 'Fuel', 'Food', 'First aid kit', 'Spare tyres', 'Batteries'],
  sea: ['Drinking water', 'Fuel', 'Life jackets', 'Flares', 'First aid kit', 'Food'],
  rescue: ['Water', 'Blankets', 'Bandages', 'Oxygen', 'Stretchers', 'Food', 'Fuel'],
  event: ['Water', 'First aid kit', 'Barriers', 'Radios', 'Cups', 'Toilet paper'],
  factory: ['First aid kit', 'Gloves', 'Ear plugs', 'Spill kit', 'Eye wash', 'Packing material'],
  farm: ['Animal feed', 'Water', 'Fuel', 'First aid kit', 'Seed', 'Fence wire'],
  general: ['Water', 'Food', 'First aid kit', 'Batteries', 'Fuel'],
};
