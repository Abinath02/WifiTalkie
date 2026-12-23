import type { Headcount, HeadcountRow, HeadcountState } from '../../core/fields';
import { formatAgo } from './sosView';

const STATE_TEXT: Record<HeadcountState, string> = {
  ok: 'OK',
  help: 'Needs help',
  missing: 'No answer',
  late: 'Check-in is late',
  none: 'No check-in yet',
};

export function headcountRowText(row: HeadcountRow, nowSec: number): string {
  const text = STATE_TEXT[row.state];
  return row.at === null ? text : `${text} · ${formatAgo(row.at, nowSec)}`;
}

export function headcountTitle(h: Headcount, rollActive: boolean): string {
  const total = h.rows.length;
  const help = h.help > 0 ? ` · ${h.help} ${h.help === 1 ? 'needs' : 'need'} help` : '';
  if (rollActive) return `${h.ok + h.help} of ${total} answered${help}`;
  return `${h.ok} of ${total} OK${h.open > 0 ? ` · ${h.open} late` : ''}${help}`;
}

/** What the talk screen asks this phone's user, if anything. */
export type FieldPrompt = { kind: 'roll'; by: string } | { kind: 'due' } | null;

export function fieldPrompt(input: {
  roll: { startedBy: string; answered: boolean } | null;
  /** Seconds since the own last check-in, null when never. */
  sinceCheckInSec: number | null;
  checkInMin: number;
  online: boolean;
}): FieldPrompt {
  if (input.roll !== null) {
    return input.roll.answered ? null : { kind: 'roll', by: input.roll.startedBy };
  }
  if (!input.online || input.checkInMin <= 0) return null;
  const { sinceCheckInSec: since } = input;
  return since === null || since > input.checkInMin * 60 ? { kind: 'due' } : null;
}

/** "tel:" link for the emergency number, or null when it holds no number. */
export function telUrl(text: string): string | null {
  const m = /\+?\d[\d\s()/-]*/.exec(text);
  const digits = m === null ? '' : m[0].replace(/[^\d+]/g, '');
  return digits.replace('+', '').length >= 2 ? `tel:${digits}` : null;
}
