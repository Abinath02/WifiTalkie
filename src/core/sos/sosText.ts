/**
 * SOS messages (ADR-042) ride in the signed chat log as CHAT_TEXT entries, so they are signed,
 * synced to members who were offline, and kept in history. The first line is readable by any
 * version of the app; the last line is a machine marker that starts with an invisible separator
 * (U+2063) which the composer strips, so typed text can never look like an SOS.
 */
export const SOS_MARKER_CHAR = '\u2063';
const MARKER_PREFIX = `${SOS_MARKER_CHAR}WTSOS1:`;

export type SosKind = 'sos' | 'clear';
export type SosReason = 'manual' | 'mandown' | 'fall';

export interface SosSignal {
  kind: SosKind;
  reason: SosReason;
}

const REASONS: readonly SosReason[] = ['manual', 'mandown', 'fall'];

export function sosReasonLabel(reason: SosReason): string {
  if (reason === 'mandown') return 'Man down (no movement)';
  if (reason === 'fall') return 'Fall detected';
  return 'Needs help';
}

export function encodeSosText(signal: SosSignal): string {
  const human =
    signal.kind === 'sos'
      ? `🆘 SOS: ${sosReasonLabel(signal.reason)}`
      : '✅ SOS cancelled: I am OK';
  return `${human}\n${MARKER_PREFIX}${signal.kind}:${signal.reason}`;
}

/** The SOS signal in a chat message, or null for ordinary text. */
export function parseSosText(text: string): SosSignal | null {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  if (i < 0) return null;
  const parts = text.slice(i + 1 + MARKER_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const [kind, reason] = parts;
  if (kind !== 'sos' && kind !== 'clear') return null;
  if (!(REASONS as readonly string[]).includes(reason)) return null;
  return { kind, reason: reason as SosReason };
}

/** Text to show in chat: the marker line removed. */
export function sosDisplayText(text: string): string {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  return i < 0 ? text : text.slice(0, i);
}

/** Removes the marker character from user-typed text. */
export function stripSosMarker(text: string): string {
  return text.split(SOS_MARKER_CHAR).join('');
}

export interface SosMessageLike {
  roomId: number;
  authorPeerId: string;
  authorName: string | null;
  isSelf: boolean;
  seq: number;
  claimedAt: number;
  text: string;
  entryHashPrefix: string;
}

export interface SosAlert {
  authorPeerId: string;
  authorName: string | null;
  isSelf: boolean;
  reason: SosReason;
  claimedAt: number;
  roomId: number;
  entryHashPrefix: string;
}

/** An SOS older than this without a cancel is no longer shown as active. */
export const SOS_ACTIVE_MAX_AGE_SEC = 6 * 60 * 60;

/**
 * Active SOS per member: the member's newest SOS signal (by claimed time, then seq) across
 * every room is an SOS, not a cancel, and is younger than SOS_ACTIVE_MAX_AGE_SEC.
 */
export function activeSosAlerts(messages: readonly SosMessageLike[], nowSec: number): SosAlert[] {
  const newest = new Map<string, { m: SosMessageLike; s: SosSignal }>();
  for (const m of messages) {
    const s = parseSosText(m.text);
    if (s === null) continue;
    const prev = newest.get(m.authorPeerId);
    if (
      prev === undefined ||
      m.claimedAt > prev.m.claimedAt ||
      (m.claimedAt === prev.m.claimedAt &&
        (m.seq > prev.m.seq || (m.seq === prev.m.seq && s.kind === 'clear')))
    ) {
      newest.set(m.authorPeerId, { m, s });
    }
  }
  const out: SosAlert[] = [];
  for (const { m, s } of newest.values()) {
    if (s.kind !== 'sos' || nowSec - m.claimedAt > SOS_ACTIVE_MAX_AGE_SEC) continue;
    out.push({
      authorPeerId: m.authorPeerId,
      authorName: m.authorName,
      isSelf: m.isSelf,
      reason: s.reason,
      claimedAt: m.claimedAt,
      roomId: m.roomId,
      entryHashPrefix: m.entryHashPrefix,
    });
  }
  return out.sort((a, b) => b.claimedAt - a.claimedAt);
}
