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
