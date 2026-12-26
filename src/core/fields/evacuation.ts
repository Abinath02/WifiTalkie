/**
 * "Everybody out" (ADR-071): like a fire alarm, anybody in the team can press it. Every phone
 * sounds until its person answers, and the headcount shows who is not out yet.
 */
import type { FieldMember, FieldStatus, RollCall } from './fieldStatus';

export interface EvacuationAlarm {
  title: string;
  text: string;
}

/** "Gas · go to Gate 1" */
export function evacuationText(roll: RollCall): string {
  const { why = '', meet = '' } = roll.out ?? {};
  return [...(why ? [why] : []), ...(meet ? [`go to ${meet}`] : [])].join(' · ');
}

function selfId(members: readonly FieldMember[]): string | null {
  return members.find((m) => m.isSelf)?.peerIdHex.toLowerCase() ?? null;
}

/** The evacuation this person has not answered yet. */
export function unansweredEvacuation(
  status: FieldStatus,
  members: readonly FieldMember[]
): RollCall | null {
  const self = selfId(members);
  const { roll } = status;
  return roll !== null && roll.out !== null && self !== null && !roll.answers.has(self)
    ? roll
    : null;
}

/** The person who called it knows already: their phone shows the question without the siren. */
export function evacuationAlarm(
  status: FieldStatus,
  members: readonly FieldMember[]
): EvacuationAlarm | null {
  const roll = unansweredEvacuation(status, members);
  if (roll === null || roll.out === null) return null;
  const self = selfId(members);
  if (roll.out.calls.some((c) => c.peer === self)) return null;
  const go = roll.out.meet === '' ? 'Leave now.' : `Go to: ${roll.out.meet}.`;
  return {
    title: `EVERYBODY OUT${roll.out.why === '' ? '' : `: ${roll.out.why}`}`,
    text: `${go} Then open WifiTalkie and tap "I'm out". From ${roll.startedBy}.`,
  };
}

/** Leaders, or whoever pressed it by mistake. */
export function canEndEvacuation(roll: RollCall, members: readonly FieldMember[]): boolean {
  const self = members.find((m) => m.isSelf);
  if (self === undefined || roll.out === null) return false;
  const id = self.peerIdHex.toLowerCase();
  return self.leads || roll.out.calls.some((c) => c.peer === id);
}
