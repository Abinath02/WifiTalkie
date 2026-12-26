import {
  casualtyNow,
  conditionText,
  dangersAt,
  formatClock,
  isCheckDue,
  isLate,
  type Casualty,
  type Danger,
  type Headcount,
  type HeadcountRow,
  type HeadcountState,
  type Job,
  type Supply,
  type SupplyLevel,
  type Trip,
  type TripBoard,
} from '../../core/fields';
import { formatAgo } from './sosView';

const STATE_TEXT: Record<HeadcountState, string> = {
  ok: 'OK',
  help: 'Needs help',
  missing: 'No answer',
  late: 'Check-in is late',
  none: 'No check-in yet',
  off: 'Off duty',
};

export function headcountRowText(row: HeadcountRow, nowSec: number, out = false): string {
  const text = [
    out && row.state === 'ok' ? 'Out' : STATE_TEXT[row.state],
    ...(row.place ? [row.place] : []),
    ...((row.people ?? 1) > 1 ? [`${row.people} people`] : []),
    ...(row.wasOff === true ? ['was off duty'] : []),
  ].join(' · ');
  return row.at === null ? text : `${text} · ${formatAgo(row.at, nowSec)}`;
}

export function headcountTitle(h: Headcount, rollActive: boolean, out = false): string {
  const total = h.rows.length;
  const help = h.help > 0 ? ` · ${h.help} ${h.help === 1 ? 'needs' : 'need'} help` : '';
  if (out) return `${h.ok} of ${total} out${help}`;
  if (rollActive) return `${h.ok + h.help} of ${total} answered${help}`;
  const off = h.off > 0 ? ` · ${h.off} off duty` : '';
  return `${h.ok} of ${total} OK${h.open > 0 ? ` · ${h.open} late` : ''}${help}${off}`;
}

/** "Not out yet: Ravi (Shaft 2, 3 people), Mala". Those who were off duty are only counted. */
export function notOutText(h: Headcount, max = 4): string {
  const missing = h.rows.filter((r) => r.state === 'missing');
  const here = missing.filter((r) => r.wasOff !== true);
  const off = missing.length - here.length;
  const names = here.slice(0, max).map((r) => {
    const where = [
      ...(r.place ? [r.place] : []),
      ...((r.people ?? 1) > 1 ? [`${r.people} people`] : []),
    ].join(', ');
    return where === '' ? r.name : `${r.name} (${where})`;
  });
  if (here.length > max) names.push(`${here.length - max} more`);
  if (off > 0) names.push(`${off} who ${off === 1 ? 'was' : 'were'} off duty`);
  return names.length === 0 ? '' : `Not out yet: ${names.join(', ')}`;
}

/** What the talk screen asks this phone's user, if anything. */
export type FieldPrompt =
  { kind: 'roll'; by: string } | { kind: 'trip'; place: string } | { kind: 'due' } | null;

export function fieldPrompt(input: {
  roll: { startedBy: string; answered: boolean } | null;
  /** The own trip when its return time has passed. */
  lateTrip: { place: string } | null;
  /** Seconds since the own last check-in, null when never. */
  sinceCheckInSec: number | null;
  /** Said "Off duty" since then. */
  offDuty: boolean;
  checkInMin: number;
  online: boolean;
}): FieldPrompt {
  if (input.roll !== null && !input.roll.answered) {
    return { kind: 'roll', by: input.roll.startedBy };
  }
  if (input.lateTrip !== null) return { kind: 'trip', place: input.lateTrip.place };
  if (input.roll !== null || !input.online || input.offDuty || input.checkInMin <= 0) return null;
  const { sinceCheckInSec: since } = input;
  return since === null || since > input.checkInMin * 60 ? { kind: 'due' } : null;
}

/** "45 min", "2 h", "1 h 30 min", "2 days". */
export function formatDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m >= 1440 && m % 1440 === 0) return m === 1440 ? '1 day' : `${m / 1440} days`;
  if (m < 60) return `${m} min`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function tripBoardTitle(b: TripBoard): string {
  if (b.trips.length === 0) return 'Nobody';
  const people = `${b.people} ${b.people === 1 ? 'person' : 'people'}`;
  return b.late > 0 ? `${people} · ${b.late} late` : people;
}

export function tripRowText(t: Trip, nowSec: number): string {
  const group = t.people > 1 ? ` · ${t.people} people` : '';
  return isLate(t, nowSec)
    ? `late by ${formatDuration(Math.max(1, Math.floor((nowSec - t.backAt) / 60)))}${group}`
    : `back by ${formatClock(t.backAt, nowSec)}${group}`;
}

/** "just now", "20 min ago", "5 h ago", "3 days ago". */
export function dangerAge(atSec: number, nowSec: number): string {
  const days = Math.floor((nowSec - atSec) / 86_400);
  return days < 2 ? formatAgo(atSec, nowSec) : `${days} days ago`;
}

export function dangerBoardTitle(dangers: readonly Danger[]): string {
  if (dangers.length === 0) return 'No open dangers reported';
  const stop = dangers.filter((d) => d.level === 'stop').length;
  return `${dangers.length} open${stop > 0 ? ` · ${stop} keep out` : ''}`;
}

/** "Keep out" dangers for this person: of the whole site, or where their open trip goes. */
export function dangersForSelf(dangers: readonly Danger[], ownTrip: Trip | null): Danger[] {
  return dangersAt(dangers, ownTrip?.place ?? '').filter((d) => d.level === 'stop');
}

export function jobBoardTitle(jobs: readonly Job[]): string {
  if (jobs.length === 0) return 'No open jobs';
  const free = jobs.filter((j) => j.doers.length === 0).length;
  return `${jobs.length} open${free > 0 ? ` · ${free} nobody yet` : ''}`;
}

/** "Nobody yet", "Kumar is on it", "For Kumar, no answer yet". With `you`, this phone's user is "you". */
export function jobStateText(j: Job, you = false): string {
  const nameOf = (p: { name: string; isSelf: boolean }) => (you && p.isSelf ? 'you' : p.name);
  if (j.doers.length > 0) {
    const names = j.doers.map(nameOf).join(', ');
    const text = `${names} ${j.doers.length > 1 || names === 'you' ? 'are' : 'is'} on it`;
    return text.startsWith('you') ? `Y${text.slice(1)}` : text;
  }
  const p = j.forPerson;
  if (p === null) return 'Nobody yet';
  return j.cannot.includes(p.peerIdHex.toLowerCase())
    ? `Nobody yet, ${nameOf(p)} cannot do it`
    : `For ${nameOf(p)}, no answer yet`;
}

export const SUPPLY_LEVEL_TEXT: Record<SupplyLevel, string> = {
  ok: 'Enough',
  low: 'Low',
  out: 'Nothing left',
};

export function supplyBoardTitle(supplies: readonly Supply[]): string {
  if (supplies.length === 0) return 'Nothing written down yet';
  const count = (level: SupplyLevel) => supplies.filter((s) => s.level === level).length;
  const [low, out] = [count('low'), count('out')];
  return [
    `${supplies.length} ${supplies.length === 1 ? 'item' : 'items'}`,
    ...(out > 0 ? [`${out} empty`] : []),
    ...(low > 0 ? [`${low} low`] : []),
  ].join(' · ');
}

/** "Base camp · Ravi, 20 min ago". With `you`, this phone's user is "you". */
export function supplyRowText(s: Supply, nowSec: number, you = false): string {
  const by = `${you && s.isSelf ? 'you' : s.name}, ${dangerAge(s.at, nowSec)}`;
  return s.place === '' ? by : `${s.place} · ${by}`;
}

export function hurtBoardTitle(hurt: readonly Casualty[]): string {
  if (hurt.length === 0) return 'No hurt people reported';
  return `${hurt.length} ${hurt.length === 1 ? 'person' : 'people'} hurt`;
}

/** "Awake and clear, breathing normally · checked 5 min ago" */
export function hurtStateText(c: Casualty, nowSec: number): string {
  const now = casualtyNow(c);
  const state = conditionText(now) || 'Not checked for reaction and breathing';
  const due = isCheckDue(c, nowSec) ? ', check again' : '';
  return `${state} · checked ${formatAgo(now.at, nowSec)}${due}`;
}

/** "tel:" link for the emergency number, or null when it holds no number. */
export function telUrl(text: string): string | null {
  const m = /\+?\d[\d\s()/-]*/.exec(text);
  const digits = m === null ? '' : m[0].replace(/[^\d+]/g, '');
  return digits.replace('+', '').length >= 2 ? `tel:${digits}` : null;
}
