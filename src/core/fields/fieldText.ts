/**
 * Field messages (ADR-061): roll call, check-in and site info. Like SOS, files and pins they ride
 * in the signed chat log as CHAT_TEXT: readable lines first, then a marker line that starts with
 * U+2063, which the composer strips. An older app shows the readable part.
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

export type CheckInState = 'ok' | 'help';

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

export type FieldSignal =
  | { kind: 'roll'; id: string }
  | { kind: 'rollEnd'; id: string }
  | { kind: 'checkIn'; state: CheckInState; rollId: string | null }
  | { kind: 'site'; site: SiteInfo };

export const SITE_LIMITS = {
  emergencyPhone: 30,
  meetingPoint: 60,
  medical: 100,
  notes: 300,
} as const;
export const CHECK_IN_MAX_MIN = 24 * 60;

const ROLL_ID_RE = /^[0-9a-f]{8}$/;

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

export function encodeFieldText(sig: FieldSignal): string {
  if (sig.kind === 'roll' || sig.kind === 'rollEnd') {
    if (!ROLL_ID_RE.test(sig.id)) throw new RangeError('bad roll call id');
    return sig.kind === 'roll'
      ? `📋 Roll call: check in now\n${MARKER_PREFIX}roll:${sig.id}`
      : `📋 Roll call ended\n${MARKER_PREFIX}end:${sig.id}`;
  }
  if (sig.kind === 'checkIn') {
    if (sig.rollId !== null && !ROLL_ID_RE.test(sig.rollId))
      throw new RangeError('bad roll call id');
    const human = sig.state === 'ok' ? '✅ Checked in: I am OK' : '⚠️ Checked in: I need help';
    return `${human}\n${MARKER_PREFIX}in:${sig.state}:${sig.rollId ?? '-'}`;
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

function parseSite(b64: string): SiteInfo | null {
  const bytes = base64UrlDecode(b64);
  const json = bytes === null ? null : bytesToUtf8Strict(bytes);
  if (json === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length < 6) return null;
  const [field, emergencyPhone, meetingPoint, medical, notes, checkInMin] = v as unknown[];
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

/** The field signal in a chat message, or null for anything else. Never throws. */
export function parseFieldText(text: string): FieldSignal | null {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  if (i < 0) return null;
  const parts = text.slice(i + 1 + MARKER_PREFIX.length).split(':');
  const [kind, a, b] = parts;
  if (parts.length === 2 && kind === 'site') {
    const site = parseSite(a);
    return site === null ? null : { kind: 'site', site };
  }
  if (parts.length === 2 && (kind === 'roll' || kind === 'end') && ROLL_ID_RE.test(a)) {
    return { kind: kind === 'roll' ? 'roll' : 'rollEnd', id: a };
  }
  if (parts.length === 3 && kind === 'in' && (a === 'ok' || a === 'help')) {
    if (b !== '-' && !ROLL_ID_RE.test(b)) return null;
    return { kind: 'checkIn', state: a, rollId: b === '-' ? null : b };
  }
  return null;
}

/** Text to show in chat and notifications: the marker line removed. */
export function fieldDisplayText(text: string): string {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  return i < 0 ? text : text.slice(0, i);
}
