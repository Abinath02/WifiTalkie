/**
 * Casualty cards (ADR-070): what happened to a hurt person, how they were at each check, and what
 * was done, until the ambulance has them. Chat entries like jobs, so they are signed and reach
 * phones that were offline. The handover follows ATMIST (docs/FIELDS.md).
 */
import type { FieldMember, FieldMessageLike } from './fieldStatus';
import {
  conditionText,
  formatClock,
  parseFieldText,
  type HurtCheck,
  type HurtEnd,
} from './fieldText';

/** Look again at least this often; sooner for children, older people and bad injuries. */
export const HURT_CHECK_SEC = 15 * 60;

export interface CasualtyCheck extends HurtCheck {
  by: string;
  at: number;
}

export interface Casualty {
  id: string;
  /** Who wrote the card. */
  peerIdHex: string;
  name: string;
  isSelf: boolean;
  what: string;
  /** May be empty. */
  place: string;
  /** "Man, about 40". May be empty. */
  who: string;
  injuries: string;
  /** When it happened, as the writer said. */
  hurtAt: number;
  /** Oldest first; the first one comes with the card. Never empty. */
  checks: CasualtyCheck[];
  /** Lower-case peer ids of the writer and everyone who checked. */
  helpers: string[];
  /** Null while the team looks after them. */
  closed: { by: string; at: number; how: HurtEnd } | null;
}

export const EMPTY_CASUALTIES: readonly Casualty[] = [];

/**
 * Every casualty in the messages, closed ones too. Anyone can add a check. The card is closed by
 * its writer, a leader, or someone who checked.
 */
export function deriveCasualties(
  messages: readonly FieldMessageLike[],
  members: readonly FieldMember[]
): Casualty[] {
  const byId = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m]));
  const nameOf = (m: FieldMessageLike) =>
    byId.get(m.authorPeerId.toLowerCase())?.name ?? m.authorName ?? m.authorPeerId.slice(0, 8);
  const found = new Map<string, { card: Casualty; seq: number }>();
  const checks = new Map<string, { m: FieldMessageLike; check: HurtCheck }[]>();
  const ends = new Map<string, { m: FieldMessageLike; how: HurtEnd }[]>();

  for (const m of messages) {
    const s = parseFieldText(m.text);
    if (s === null) continue;
    if (s.kind === 'hurtCheck') {
      checks.set(s.id, [...(checks.get(s.id) ?? []), { m, check: s.check }]);
    } else if (s.kind === 'hurtEnd') {
      ends.set(s.id, [...(ends.get(s.id) ?? []), { m, how: s.how }]);
    } else if (s.kind === 'hurt') {
      const author = m.authorPeerId.toLowerCase();
      // The first card counts: what was written at the time is not changed later.
      const key = `${author}:${s.id}`;
      const prev = found.get(key);
      if (prev !== undefined && prev.seq <= m.seq) continue;
      const card: Casualty = {
        id: s.id,
        peerIdHex: m.authorPeerId,
        name: nameOf(m),
        isSelf: byId.get(author)?.isSelf === true,
        what: s.what,
        place: s.place,
        who: s.who,
        injuries: s.injuries,
        hurtAt: s.at,
        checks: [{ ...s.check, by: nameOf(m), at: m.claimedAt }],
        helpers: [author],
        closed: null,
      };
      found.set(key, { card, seq: m.seq });
    }
  }

  return Array.from(found.values(), ({ card }) => {
    const later = (checks.get(card.id) ?? []).sort(
      (a, b) => a.m.claimedAt - b.m.claimedAt || a.m.seq - b.m.seq
    );
    const helpers = new Set([
      ...card.helpers,
      ...later.map(({ m }) => m.authorPeerId.toLowerCase()),
    ]);
    const end = (ends.get(card.id) ?? [])
      .filter(({ m }) => {
        const by = m.authorPeerId.toLowerCase();
        return helpers.has(by) || byId.get(by)?.leads === true;
      })
      .sort((a, b) => a.m.claimedAt - b.m.claimedAt)[0];
    return {
      ...card,
      checks: [
        ...card.checks,
        ...later.map(({ m, check }) => ({ ...check, by: nameOf(m), at: m.claimedAt })),
      ],
      helpers: [...helpers],
      closed: end === undefined ? null : { by: nameOf(end.m), at: end.m.claimedAt, how: end.how },
    };
  });
}

/** The newest check that says how the person is, field by field: a later check may leave one out. */
export function casualtyNow(c: Casualty): Pick<HurtCheck, 'awake' | 'breathing'> & { at: number } {
  const newest = [...c.checks].reverse();
  return {
    awake: newest.find((x) => x.awake !== null)?.awake ?? null,
    breathing: newest.find((x) => x.breathing !== null)?.breathing ?? null,
    at: newest[0].at,
  };
}

/** Not fully awake, or not breathing normally. */
export function isSerious(c: Casualty): boolean {
  const { awake, breathing } = casualtyNow(c);
  return (awake !== null && awake !== 'A') || (breathing !== null && breathing !== 'ok');
}

export function isCheckDue(c: Casualty, nowSec: number): boolean {
  return nowSec - casualtyNow(c).at > HURT_CHECK_SEC;
}

/** The first aid card that this state needs now, or null. */
export function aidForCasualty(c: Casualty): 'cpr' | 'recovery' | null {
  const { awake, breathing } = casualtyNow(c);
  if (breathing === 'none' || (awake === 'U' && breathing === 'bad')) return 'cpr';
  return awake === 'U' && breathing === 'ok' ? 'recovery' : null;
}

/** The open ones: serious first, then the one that was not looked at for the longest time. */
export function openCasualties(all: readonly Casualty[]): Casualty[] {
  return all
    .filter((c) => c.closed === null)
    .sort(
      (a, b) =>
        Number(isSerious(b)) - Number(isSerious(a)) ||
        casualtyNow(a).at - casualtyNow(b).at ||
        a.what.localeCompare(b.what)
    );
}

/** "Fell from height · Block B" */
export function casualtyText(c: { what: string; place: string }): string {
  return c.place === '' ? c.what : `${c.what} · ${c.place}`;
}

/** What to tell the ambulance crew, in the order they ask for it (ATMIST). */
export function handoverText(c: Casualty, nowSec: number): string {
  const clock = (sec: number) => formatClock(sec, nowSec);
  const min = Math.max(0, Math.round((nowSec - c.hurtAt) / 60));
  const lines = (label: string, list: readonly string[]) =>
    list.length === 0
      ? [`${label}: not written down`]
      : [`${label}:`, ...list.map((l) => `- ${l}`)];
  const signs = c.checks.flatMap((k) => {
    const text = [conditionText(k), k.seen].filter((t) => t !== '').join('; ');
    return text === '' ? [] : [`${clock(k.at)} ${text} (${k.by})`];
  });
  const did = c.checks.flatMap((k) => (k.did === '' ? [] : [`${clock(k.at)} ${k.did} (${k.by})`]));
  return [
    'Handover (ATMIST)',
    `Age: ${c.who || 'not written down'}`,
    `Time: ${clock(c.hurtAt)}, ${min < 120 ? `${min} min` : `${Math.floor(min / 60)} h`} ago`,
    `What happened: ${c.what}`,
    `Injuries: ${c.injuries || 'not written down'}`,
    ...lines('Signs', signs),
    ...lines('Treatment', did),
    ...(c.place === '' ? [] : [`Place: ${c.place}`]),
    ...(c.closed === null ? [] : [`${HURT_END_TEXT[c.closed.how]}: ${clock(c.closed.at)}`]),
  ].join('\n');
}

export const HURT_END_TEXT: Record<HurtEnd, string> = {
  handed: 'Handed over',
  well: 'No more help needed',
};

/** What usually happens, to tap instead of typing. General knowledge, no complete list. */
export const HURT_WORDS: readonly string[] = [
  'Fell',
  'Hit by something',
  'Trapped or crushed',
  'Cut',
  'Burn',
  'Electric shock',
  'Bad air or gas',
  'Too hot',
  'Too cold',
  'Bite or sting',
  'Vehicle accident',
  'Suddenly ill',
];
