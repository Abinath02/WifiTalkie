/**
 * Field messages (ADR-061, ADR-063, ADR-065, ADR-067, ADR-070, ADR-071, ADR-074): roll call, check-in,
 * site info, trips, dangers, jobs, hurt people, "everybody out" and supplies. Like SOS, files and pins they ride in the signed chat log as CHAT_TEXT: readable
 * lines first, then a marker line that starts with U+2063, which the composer strips. An older app
 * shows the readable part.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToUtf8Strict,
  utf8ToBytes,
} from '../crypto/primitives';
import { SOS_MARKER_CHAR } from '../sos/sosText';

import { isFieldId } from './profiles';
import type { FieldId } from './types';

const MARKER_PREFIX = `${SOS_MARKER_CHAR}WTFLD1:`;

/** `off`: the shift is over, no more check-ins (ADR-064). An older app shows it as text. */
export type CheckInState = 'ok' | 'help' | 'off';

const CHECK_IN_TEXT: Record<CheckInState, string> = {
  ok: '✅ Checked in: I am OK',
  help: '⚠️ Checked in: I need help',
  off: '👋 Off duty',
};

/** What everyone on the site must know. Written by the admin or a supervisor. */
export interface SiteInfo {
  field: FieldId | null;
  emergencyPhone: string;
  meetingPoint: string;
  medical: string;
  notes: string;
  /** Check-in interval in minutes; 0 = off. */
  checkInMin: number;
}

/** `stop`: nobody goes there. `care`: go, but watch out. */
export type DangerLevel = 'care' | 'stop';

/** `cancel`: nobody needs it any more. */
export type JobMove = 'take' | 'drop' | 'done' | 'cancel';

const JOB_MOVE_TEXT: Record<JobMove, string> = {
  take: '🙋 I do it',
  drop: '↩️ I cannot do it',
  done: '✅ Job done',
  cancel: '✖️ Not needed any more',
};

/** How much is left: enough, running low, nothing. */
export type SupplyLevel = 'ok' | 'low' | 'out';

const SUPPLY_TEXT: Record<SupplyLevel | 'gone', string> = {
  ok: 'Enough',
  low: 'Running low',
  out: 'Nothing left',
  gone: 'Not on the list any more',
};

/** One look at a hurt person (ADR-070). Null and '' mean: not looked at, not written down. */
export interface HurtCheck {
  /** ACVPU: alert, new confusion, reacts to voice, to pain, unresponsive. */
  awake: 'A' | 'C' | 'V' | 'P' | 'U' | null;
  breathing: 'ok' | 'bad' | 'none' | null;
  /** Pulse, colour, another injury. */
  seen: string;
  /** What was done for them. */
  did: string;
}

/** `handed`: the ambulance has them. `well`: they need no more help. */
export type HurtEnd = 'handed' | 'well';

export type FieldSignal =
  | { kind: 'roll'; id: string }
  /** Everybody leaves now and answers like at a roll call. `why` and `meet` may be empty. */
  | { kind: 'out'; id: string; why: string; meet: string }
  | { kind: 'outEnd'; id: string }
  | { kind: 'rollEnd'; id: string }
  | { kind: 'checkIn'; state: CheckInState; rollId: string | null }
  | { kind: 'site'; site: SiteInfo }
  | { kind: 'trip'; id: string; backAt: number; place: string; people: number }
  /** `own`: ended by the person who was out, else by a leader, who names them in the text. */
  | { kind: 'tripEnd'; id: string; own: true }
  | { kind: 'tripEnd'; id: string; own: false; who?: string }
  | { kind: 'danger'; id: string; level: DangerLevel; what: string; place: string }
  /** `text` names the danger for people who read the chat. */
  | { kind: 'dangerEnd'; id: string; text?: string }
  /** `forPeer`: lower-case peer id of the chosen person. `forName` is only for the readable text. */
  | {
      kind: 'job';
      id: string;
      urgent: boolean;
      what: string;
      place: string;
      forPeer: string | null;
      forName?: string;
    }
  /** `text` names the job for people who read the chat. */
  | { kind: 'jobMove'; id: string; move: JobMove; text?: string }
  /** `at`: when it happened, in seconds. */
  | {
      kind: 'hurt';
      id: string;
      at: number;
      what: string;
      place: string;
      who: string;
      injuries: string;
      check: HurtCheck;
    }
  /** `text` names the casualty for people who read the chat. */
  | { kind: 'hurtCheck'; id: string; check: HurtCheck; text?: string }
  | { kind: 'hurtEnd'; id: string; how: HurtEnd; text?: string }
  /**
   * The whole item every time. `gone`: taken off the board. `after`: the order of the entry it
   * replaces, so that it counts as newer even when that phone's clock was ahead. 0 = a new item.
   */
  | {
      kind: 'stock';
      id: string;
      level: SupplyLevel | 'gone';
      what: string;
      place: string;
      amount: string;
      after: number;
    };

export const SITE_LIMITS = {
  emergencyPhone: 30,
  meetingPoint: 60,
  medical: 100,
  notes: 300,
} as const;
export const CHECK_IN_MAX_MIN = 24 * 60;
export const TRIP_PLACE_MAX = 60;
export const TRIP_PEOPLE_MAX = 99;
export const DANGER_WHAT_MAX = 80;
export const JOB_WHAT_MAX = 80;
/** "Bring more: " and this still fit into a job. */
export const SUPPLY_LIMITS = { what: 60, amount: 24 } as const;
export const HURT_LIMITS = { what: 80, who: 40, injuries: 100, seen: 100, did: 100 } as const;

const ROLL_ID_RE = /^[0-9a-f]{8}$/;
const PEER_ID_RE = /^[0-9a-f]{64}$/;
const SECONDS_RE = /^[1-9]\d{0,9}$/;

/** "14:30", with the date when it is not the day of `refSec`. In this phone's time zone. */
export function formatClock(sec: number, refSec: number): string {
  const d = new Date(sec * 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(refSec * 1000).toDateString()
    ? time
    : `${time} on ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function cleanPeople(n: number): number {
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 1), TRIP_PEOPLE_MAX) : 1;
}

/** At most `max` characters, no control characters except line breaks when `lines`. */
export function cleanField(text: string, max: number, lines = false): string {
  const kept = lines ? text.replace(/\r\n?/g, '\n') : text.replace(/[\r\n]+/g, ' ');
  const flat = kept.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2063]/g, ' ').trim();
  return Array.from(flat).slice(0, max).join('').trim();
}

export function cleanSiteInfo(s: SiteInfo): SiteInfo {
  const min = Math.round(s.checkInMin);
  return {
    field: isFieldId(s.field) ? s.field : null,
    emergencyPhone: cleanField(s.emergencyPhone, SITE_LIMITS.emergencyPhone),
    meetingPoint: cleanField(s.meetingPoint, SITE_LIMITS.meetingPoint),
    medical: cleanField(s.medical, SITE_LIMITS.medical),
    notes: cleanField(s.notes, SITE_LIMITS.notes, true),
    checkInMin: Number.isFinite(min) ? Math.min(Math.max(min, 0), CHECK_IN_MAX_MIN) : 0,
  };
}

function siteLines(s: SiteInfo): string[] {
  const out = ['📌 Site info'];
  if (s.emergencyPhone) out.push(`Emergency: ${s.emergencyPhone}`);
  if (s.meetingPoint) out.push(`Meeting point: ${s.meetingPoint}`);
  if (s.medical) out.push(`Medical: ${s.medical}`);
  if (s.checkInMin > 0) out.push(`Check in every ${s.checkInMin} min`);
  if (s.notes) out.push(s.notes);
  return out;
}

export const AWAKE_TEXT: Record<NonNullable<HurtCheck['awake']>, string> = {
  A: 'Awake and clear',
  C: 'Newly confused',
  V: 'Reacts to voice only',
  P: 'Reacts to pain only',
  U: 'No reaction',
};
export const BREATHING_TEXT: Record<NonNullable<HurtCheck['breathing']>, string> = {
  ok: 'breathing normally',
  bad: 'not breathing normally',
  none: 'NOT BREATHING',
};

/** "Awake and clear, breathing normally"; empty when neither was looked at. */
export function conditionText(c: Pick<HurtCheck, 'awake' | 'breathing'>): string {
  const parts = [
    ...(c.awake === null ? [] : [AWAKE_TEXT[c.awake]]),
    ...(c.breathing === null ? [] : [BREATHING_TEXT[c.breathing]]),
  ].join(', ');
  return parts.charAt(0).toUpperCase() + parts.slice(1);
}

function cleanCheck(c: HurtCheck): HurtCheck {
  return {
    awake: c.awake,
    breathing: c.breathing,
    seen: cleanField(c.seen, HURT_LIMITS.seen),
    did: cleanField(c.did, HURT_LIMITS.did),
  };
}

/** Readable lines of one check. */
function checkLines(c: HurtCheck): string[] {
  const state = [conditionText(c), c.seen].filter((t) => t !== '').join('; ');
  return [...(state === '' ? [] : [`Now: ${state}`]), ...(c.did === '' ? [] : [`Done: ${c.did}`])];
}

const checkArray = (c: HurtCheck) => [c.awake ?? '', c.breathing ?? '', c.seen, c.did];

/** With `nowSec` the readable return time gets a date when it is another day. */
export function encodeFieldText(sig: FieldSignal, nowSec?: number): string {
  if (sig.kind === 'roll' || sig.kind === 'rollEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad roll call id');
    return sig.kind === 'roll'
      ? `📋 Roll call: check in now\n${MARKER_PREFIX}roll:${sig.id}`
      : `📋 Roll call ended\n${MARKER_PREFIX}end:${sig.id}`;
  }
  if (sig.kind === 'out') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad evacuation');
    const why = cleanField(sig.why, DANGER_WHAT_MAX);
    const meet = cleanField(sig.meet, SITE_LIMITS.meetingPoint);
    const human = [
      `🚨 EVERYBODY OUT${why ? `: ${why}` : ' NOW'}`,
      ...(meet ? [`Go to: ${meet}`] : []),
    ];
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify([why, meet])));
    return `${human.join('\n')}\n${MARKER_PREFIX}out:${sig.id}:${data}`;
  }
  if (sig.kind === 'outEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad evacuation');
    return `🚨 Evacuation ended. Go back only when your leader says so.\n${MARKER_PREFIX}outEnd:${sig.id}`;
  }
  if (sig.kind === 'checkIn') {
    if (sig.rollId !== null && !ROLL_ID_RE.test(sig.rollId))
      throw new RangeError('bad roll call id');
    return `${CHECK_IN_TEXT[sig.state]}\n${MARKER_PREFIX}in:${sig.state}:${sig.rollId ?? '-'}`;
  }
  if (sig.kind === 'trip') {
    if (!ROLL_ID_RE.test(sig.id) || !SECONDS_RE.test(String(sig.backAt)))
      throw new RangeError('bad trip');
    const place = cleanField(sig.place, TRIP_PLACE_MAX);
    const people = cleanPeople(sig.people);
    const human = [
      place ? `🚶 Going to: ${place}` : '🚶 Going out',
      ...(people > 1 ? [`${people} people`] : []),
      `back by ${formatClock(sig.backAt, nowSec ?? sig.backAt)}`,
    ].join(' · ');
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify([place, people])));
    return `${human}\n${MARKER_PREFIX}trip:${sig.id}:${sig.backAt}:${data}`;
  }
  if (sig.kind === 'tripEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad trip');
    if (sig.own) return `✅ Back and safe\n${MARKER_PREFIX}back:${sig.id}`;
    const who = cleanField(sig.who ?? '', TRIP_PLACE_MAX) || 'Someone';
    return `✅ ${who} is back\n${MARKER_PREFIX}closed:${sig.id}`;
  }
  if (sig.kind === 'danger') {
    const what = cleanField(sig.what, DANGER_WHAT_MAX);
    const place = cleanField(sig.place, TRIP_PLACE_MAX);
    if (!ROLL_ID_RE.test(sig.id) || what === '') throw new RangeError('bad danger');
    const human = `${sig.level === 'stop' ? '⛔ Danger, keep out' : '⚠️ Danger'}: ${what} · ${place || 'whole site'}`;
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify([what, place])));
    return `${human}\n${MARKER_PREFIX}danger:${sig.id}:${sig.level}:${data}`;
  }
  if (sig.kind === 'dangerEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad danger');
    const text = cleanField(sig.text ?? '', DANGER_WHAT_MAX + TRIP_PLACE_MAX + 10);
    return `✅ Danger is over${text ? `: ${text}` : ''}\n${MARKER_PREFIX}safe:${sig.id}`;
  }
  if (sig.kind === 'job') {
    const what = cleanField(sig.what, JOB_WHAT_MAX);
    const place = cleanField(sig.place, TRIP_PLACE_MAX);
    const forPeer = sig.forPeer?.toLowerCase() ?? '';
    if (!ROLL_ID_RE.test(sig.id) || what === '' || (forPeer !== '' && !PEER_ID_RE.test(forPeer)))
      throw new RangeError('bad job');
    const forName = forPeer === '' ? '' : cleanField(sig.forName ?? '', TRIP_PLACE_MAX);
    const human = [
      `${sig.urgent ? '❗ Job, now' : '🛠️ Job'}: ${what}`,
      ...(place ? [place] : []),
      ...(forName ? [`for ${forName}`] : []),
    ].join(' · ');
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify([what, place, forPeer])));
    return `${human}\n${MARKER_PREFIX}job:${sig.id}:${sig.urgent ? 'now' : 'later'}:${data}`;
  }
  if (sig.kind === 'jobMove') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad job');
    const text = cleanField(sig.text ?? '', JOB_WHAT_MAX + TRIP_PLACE_MAX + 10);
    return `${JOB_MOVE_TEXT[sig.move]}${text ? `: ${text}` : ''}\n${MARKER_PREFIX}${sig.move}:${sig.id}`;
  }
  if (sig.kind === 'hurt') {
    const what = cleanField(sig.what, HURT_LIMITS.what);
    const place = cleanField(sig.place, TRIP_PLACE_MAX);
    const who = cleanField(sig.who, HURT_LIMITS.who);
    const injuries = cleanField(sig.injuries, HURT_LIMITS.injuries);
    if (!ROLL_ID_RE.test(sig.id) || !SECONDS_RE.test(String(sig.at)) || what === '')
      throw new RangeError('bad casualty');
    const check = cleanCheck(sig.check);
    const human = [
      `🩹 Hurt: ${[what, ...(place ? [place] : [])].join(' · ')}`,
      ...(who ? [who] : []),
      ...(injuries ? [`Injuries: ${injuries}`] : []),
      ...checkLines(check),
    ].join('\n');
    const data = base64UrlEncode(
      utf8ToBytes(JSON.stringify([what, place, who, injuries, ...checkArray(check)]))
    );
    return `${human}\n${MARKER_PREFIX}hurt:${sig.id}:${sig.at}:${data}`;
  }
  if (sig.kind === 'hurtCheck' || sig.kind === 'hurtEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad casualty');
    const text = cleanField(sig.text ?? '', HURT_LIMITS.what + TRIP_PLACE_MAX + 10);
    if (sig.kind === 'hurtEnd') {
      const how = sig.how === 'handed' ? '🚑 Handed over' : '✅ No more help needed';
      return `${how}${text ? `: ${text}` : ''}\n${MARKER_PREFIX}${sig.how}:${sig.id}`;
    }
    const check = cleanCheck(sig.check);
    const lines = checkLines(check);
    if (lines.length === 0) throw new RangeError('empty check');
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify(checkArray(check))));
    return `${[`🩹 Checked${text ? `: ${text}` : ''}`, ...lines].join('\n')}\n${MARKER_PREFIX}check:${sig.id}:${data}`;
  }
  if (sig.kind === 'stock') {
    const what = cleanField(sig.what, SUPPLY_LIMITS.what);
    const place = cleanField(sig.place, TRIP_PLACE_MAX);
    if (!ROLL_ID_RE.test(sig.id) || what === '') throw new RangeError('bad supply');
    const counted = sig.level === 'ok' || sig.level === 'low';
    const amount = counted ? cleanField(sig.amount, SUPPLY_LIMITS.amount) : '';
    const human = [
      `📦 ${SUPPLY_TEXT[sig.level]}: ${what}`,
      ...(place ? [place] : []),
      ...(amount ? [amount] : []),
    ].join(' · ');
    const data = base64UrlEncode(utf8ToBytes(JSON.stringify([what, place, amount, sig.after])));
    return `${human}\n${MARKER_PREFIX}stock:${sig.id}:${sig.level}:${data}`;
  }
  const site = cleanSiteInfo(sig.site);
  const json = JSON.stringify([
    site.field,
    site.emergencyPhone,
    site.meetingPoint,
    site.medical,
    site.notes,
    site.checkInMin,
  ]);
  return `${siteLines(site).join('\n')}\n${MARKER_PREFIX}site:${base64UrlEncode(utf8ToBytes(json))}`;
}

/** The JSON array in a marker, or null when it is broken or too short. */
function parseArray(b64: string, minLength: number): unknown[] | null {
  const bytes = base64UrlDecode(b64);
  const json = bytes === null ? null : bytesToUtf8Strict(bytes);
  if (json === null) return null;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.length >= minLength ? v : null;
  } catch {
    return null;
  }
}

function parseSite(b64: string): SiteInfo | null {
  const v = parseArray(b64, 6);
  if (v === null) return null;
  const [field, emergencyPhone, meetingPoint, medical, notes, checkInMin] = v;
  if (
    typeof emergencyPhone !== 'string' ||
    typeof meetingPoint !== 'string' ||
    typeof medical !== 'string' ||
    typeof notes !== 'string' ||
    typeof checkInMin !== 'number'
  ) {
    return null;
  }
  // A field from a newer app is unknown here: keep the rest.
  return cleanSiteInfo({
    field: isFieldId(field) ? field : null,
    emergencyPhone,
    meetingPoint,
    medical,
    notes,
    checkInMin,
  });
}

/** A value from a newer app is unknown here: keep the rest. */
function parseCheck(v: readonly unknown[]): HurtCheck | null {
  const [awake, breathing, seen, did] = v;
  if (typeof seen !== 'string' || typeof did !== 'string') return null;
  return cleanCheck({
    awake:
      awake === 'A' || awake === 'C' || awake === 'V' || awake === 'P' || awake === 'U'
        ? awake
        : null,
    breathing: breathing === 'ok' || breathing === 'bad' || breathing === 'none' ? breathing : null,
    seen,
    did,
  });
}

/** The field signal in a chat message, or null for anything else. Never throws. */
export function parseFieldText(text: string): FieldSignal | null {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  if (i < 0) return null;
  const parts = text.slice(i + 1 + MARKER_PREFIX.length).split(':');
  const [kind, a, b, c] = parts;
  if (parts.length === 2 && kind === 'site') {
    const site = parseSite(a);
    return site === null ? null : { kind: 'site', site };
  }
  if (parts.length === 2 && (kind === 'roll' || kind === 'end') && ROLL_ID_RE.test(a)) {
    return { kind: kind === 'roll' ? 'roll' : 'rollEnd', id: a };
  }
  if (parts.length === 2 && kind === 'outEnd' && ROLL_ID_RE.test(a))
    return { kind: 'outEnd', id: a };
  if (parts.length === 3 && kind === 'out' && ROLL_ID_RE.test(a)) {
    const v = parseArray(b, 2);
    if (v === null || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
    return {
      kind: 'out',
      id: a,
      why: cleanField(v[0], DANGER_WHAT_MAX),
      meet: cleanField(v[1], SITE_LIMITS.meetingPoint),
    };
  }
  if (parts.length === 3 && kind === 'in' && (a === 'ok' || a === 'help' || a === 'off')) {
    if (b !== '-' && !ROLL_ID_RE.test(b)) return null;
    return { kind: 'checkIn', state: a, rollId: b === '-' ? null : b };
  }
  if (parts.length === 2 && (kind === 'back' || kind === 'closed') && ROLL_ID_RE.test(a)) {
    return { kind: 'tripEnd', id: a, own: kind === 'back' };
  }
  if (parts.length === 2 && kind === 'safe' && ROLL_ID_RE.test(a)) {
    return { kind: 'dangerEnd', id: a };
  }
  if (
    parts.length === 2 &&
    (kind === 'take' || kind === 'drop' || kind === 'done' || kind === 'cancel') &&
    ROLL_ID_RE.test(a)
  ) {
    return { kind: 'jobMove', id: a, move: kind };
  }
  if (
    parts.length === 4 &&
    kind === 'job' &&
    ROLL_ID_RE.test(a) &&
    (b === 'now' || b === 'later')
  ) {
    const v = parseArray(c, 3);
    if (v === null) return null;
    const [w, place, forPeer] = v;
    if (typeof w !== 'string' || typeof place !== 'string' || typeof forPeer !== 'string')
      return null;
    const what = cleanField(w, JOB_WHAT_MAX);
    if (what === '' || (forPeer !== '' && !PEER_ID_RE.test(forPeer))) return null;
    return {
      kind: 'job',
      id: a,
      urgent: b === 'now',
      what,
      place: cleanField(place, TRIP_PLACE_MAX),
      forPeer: forPeer === '' ? null : forPeer,
    };
  }
  if (
    parts.length === 4 &&
    kind === 'danger' &&
    ROLL_ID_RE.test(a) &&
    (b === 'care' || b === 'stop')
  ) {
    const v = parseArray(c, 2);
    if (v === null || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
    const what = cleanField(v[0], DANGER_WHAT_MAX);
    if (what === '') return null;
    return { kind: 'danger', id: a, level: b, what, place: cleanField(v[1], TRIP_PLACE_MAX) };
  }
  if (parts.length === 2 && (kind === 'handed' || kind === 'well') && ROLL_ID_RE.test(a)) {
    return { kind: 'hurtEnd', id: a, how: kind };
  }
  if (parts.length === 3 && kind === 'check' && ROLL_ID_RE.test(a)) {
    const v = parseArray(b, 4);
    const check = v === null ? null : parseCheck(v);
    return check === null ? null : { kind: 'hurtCheck', id: a, check };
  }
  if (parts.length === 4 && kind === 'hurt' && ROLL_ID_RE.test(a) && SECONDS_RE.test(b)) {
    const v = parseArray(c, 8);
    const check = v === null ? null : parseCheck(v.slice(4));
    if (v === null || check === null) return null;
    const [w, place, who, injuries] = v;
    if (
      typeof w !== 'string' ||
      typeof place !== 'string' ||
      typeof who !== 'string' ||
      typeof injuries !== 'string'
    )
      return null;
    const what = cleanField(w, HURT_LIMITS.what);
    if (what === '') return null;
    return {
      kind: 'hurt',
      id: a,
      at: Number(b),
      what,
      place: cleanField(place, TRIP_PLACE_MAX),
      who: cleanField(who, HURT_LIMITS.who),
      injuries: cleanField(injuries, HURT_LIMITS.injuries),
      check,
    };
  }
  if (
    parts.length === 4 &&
    kind === 'stock' &&
    ROLL_ID_RE.test(a) &&
    (b === 'ok' || b === 'low' || b === 'out' || b === 'gone')
  ) {
    const v = parseArray(c, 4);
    if (v === null) return null;
    const [w, place, amount, after] = v;
    if (typeof w !== 'string' || typeof place !== 'string' || typeof amount !== 'string')
      return null;
    if (typeof after !== 'number' || (after !== 0 && !SECONDS_RE.test(String(after)))) return null;
    const what = cleanField(w, SUPPLY_LIMITS.what);
    if (what === '') return null;
    return {
      kind: 'stock',
      id: a,
      level: b,
      what,
      place: cleanField(place, TRIP_PLACE_MAX),
      amount: cleanField(amount, SUPPLY_LIMITS.amount),
      after,
    };
  }
  if (parts.length === 4 && kind === 'trip' && ROLL_ID_RE.test(a) && SECONDS_RE.test(b)) {
    const v = parseArray(c, 2);
    if (v === null) return null;
    const [place, people] = v;
    if (typeof place !== 'string' || typeof people !== 'number') return null;
    return {
      kind: 'trip',
      id: a,
      backAt: Number(b),
      place: cleanField(place, TRIP_PLACE_MAX),
      people: cleanPeople(people),
    };
  }
  return null;
}

/** Text to show in chat and notifications: the marker line removed. */
export function fieldDisplayText(text: string): string {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  return i < 0 ? text : text.slice(0, i);
}
