import { stripSosMarker } from '../../core/sos';
import { utf8ToBytes } from '../../core/crypto';

/** Message time: "14:05" today, "12 Dec 14:05" otherwise (local time). */
export function formatMessageTime(claimedAtSec: number, nowMs: number): string {
  const d = new Date(claimedAtSec * 1000);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const month = MONTHS[d.getMonth()];
  return `${d.getDate()} ${month} ${hh}:${mm}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Text that can be sent: trimmed, not empty, within the entry payload limit (UTF-8 bytes). */
export function sendableText(raw: string, maxBytes: number): string | null {
  // Typed text can never carry the SOS marker (ADR-042).
  const t = stripSosMarker(raw).trim();
  if (t.length === 0) {
    return null;
  }
  try {
    return utf8ToBytes(t).byteLength <= maxBytes ? t : null;
  } catch {
    return null;
  }
}

/** Sender label: "You", the member name, or a short peer id. */
export function authorLabel(m: {
  isSelf: boolean;
  authorName: string | null;
  authorPeerId: string;
}): string {
  if (m.isSelf) {
    return 'You';
  }
  return m.authorName ?? m.authorPeerId.slice(0, 8);
}
