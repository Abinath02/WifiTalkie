import { formatBytes } from '../../core/files';
import type { EngineBlackboxBurst } from '../../services/engine';
import { formatMessageTime } from './chatView';

export interface BlackboxRow {
  id: string;
  /** "You", the member name, or a short id. */
  talker: string;
  /** "Ch 1 · 14:05 · 0:07" */
  detail: string;
  isSelf: boolean;
}

/** "0:07", "1:30", "12:04". */
export function formatClipDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** "1.2 MB of 64 MB used". */
export function formatBlackboxUsage(totalBytes: number, maxBytes: number): string {
  return `${formatBytes(totalBytes)} of ${formatBytes(maxBytes)} used`;
}

/** Recordings newest first, labelled for the list (ADR-045). */
export function blackboxRows(
  bursts: readonly EngineBlackboxBurst[],
  input: { nowMs: number; nameForShortId: (shortIdHex: string) => string | null }
): BlackboxRow[] {
  return [...bursts]
    .sort((a, b) => b.startMs - a.startMs || (a.id < b.id ? 1 : -1))
    .map((b) => {
      const isSelf = b.direction === 'tx';
      const name = isSelf ? 'You' : input.nameForShortId(b.talkerShortIdHex)?.trim();
      return {
        id: b.id,
        talker: name || b.talkerShortIdHex.slice(0, 8),
        detail: [
          `Ch ${b.roomId}`,
          formatMessageTime(b.startMs / 1000, input.nowMs),
          formatClipDuration(b.durationMs),
        ].join(' · '),
        isSelf,
      };
    });
}

/** As many as the native side takes. */
export const SHARE_MAX = 200;

const two = (n: number) => String(n).padStart(2, '0');
const day = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/**
 * The picked recordings as one conversation, oldest first (ADR-075). The label is what the reader
 * of the file sees, so it has the date, and the name of this phone's user instead of "You".
 */
export function shareRequest(
  bursts: readonly EngineBlackboxBurst[],
  picked: ReadonlySet<string>,
  nameForShortId: (shortIdHex: string) => string | null
): { parts: { id: string; label: string }[]; name: string } | null {
  const chosen = bursts
    .filter((b) => picked.has(b.id))
    .sort((a, b) => a.startMs - b.startMs || (a.id < b.id ? -1 : 1))
    .slice(0, SHARE_MAX);
  if (chosen.length === 0) return null;
  const first = new Date(chosen[0].startMs);
  return {
    parts: chosen.map((b) => {
      const at = new Date(b.startMs);
      const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join(':');
      const who = nameForShortId(b.talkerShortIdHex)?.trim() || b.talkerShortIdHex.slice(0, 8);
      return { id: b.id, label: `${day(at)} ${time} ${who}, Ch ${b.roomId}` };
    }),
    name: `Radio ${day(first)} ${two(first.getHours())}-${two(first.getMinutes())}.ogg`,
  };
}
