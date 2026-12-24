/**
 * Check-in reminders (ADR-064). The site info sets how often people check in. The clock of a person
 * runs from their last sign of life until they say "Off duty", so nobody is late at home.
 */
import type { FieldMember, FieldStatus } from './fieldStatus';
import { formatClock } from './fieldText';
import { REMINDERS_MAX, tripReminders, type Reminder } from './trips';

/** Leaders are told this long after the check-in was due. */
export const CHECK_IN_GRACE_SEC = 10 * 60;
/** A check-in that is due for longer than this is only shown in the headcount. */
export const CHECK_IN_KEEP_SEC = 12 * 60 * 60;
/**
 * Reminders about a teammate start with this. A phone whose app does not run has not heard the
 * team, so it must not call anybody late: the native side skips them then.
 */
export const TEAM_REMINDER_PREFIX = 'team:';

export function checkInReminders(
  status: FieldStatus,
  members: readonly FieldMember[],
  nowSec: number,
  online: boolean
): { own: Reminder[]; team: Reminder[] } {
  const own: Reminder[] = [];
  const team: Reminder[] = [];
  const everySec = (status.site?.site.checkInMin ?? 0) * 60;
  if (everySec <= 0) return { own, team };
  const watch = online && members.some((m) => m.isSelf && m.leads);
  for (const m of members) {
    const last = status.lastCheckIn.get(m.peerIdHex.toLowerCase());
    if (last === undefined || last.state !== 'ok') continue;
    const due = last.at + everySec;
    if (nowSec > due + CHECK_IN_KEEP_SEC) continue;
    const id = `in:${m.peerIdHex.slice(0, 16)}:${due}`;
    const at = formatClock(last.at, due);
    if (m.isSelf) {
      own.push({
        id,
        atMs: due * 1000,
        title: 'Time to check in',
        text: `Your last check-in was at ${at}. Open WifiTalkie and tap "I'm OK", or "Off duty" when you are done.`,
      });
    } else if (watch) {
      const trip = status.trips.find(
        (t) => t.peerIdHex.toLowerCase() === m.peerIdHex.toLowerCase()
      );
      const out =
        trip === undefined
          ? ''
          : ` Out${trip.place ? ` at ${trip.place}` : ''} until ${formatClock(trip.backAt, due)}.`;
      team.push({
        id: `${TEAM_REMINDER_PREFIX}${id}`,
        atMs: (due + CHECK_IN_GRACE_SEC) * 1000,
        title: `${m.name} has not checked in`,
        text: `Last check-in at ${at}.${out} Call them. If this phone was out of Wi-Fi, it may have missed the check-in.`,
      });
    }
  }
  team.sort((a, b) => a.atMs - b.atMs);
  return { own, team };
}

/** Everything the phone has to plan, the own reminders first when there are too many. */
export function fieldReminders(
  status: FieldStatus,
  members: readonly FieldMember[],
  nowSec: number,
  online: boolean
): Reminder[] {
  const selfLeads = members.some((m) => m.isSelf && m.leads);
  const { own, team } = checkInReminders(status, members, nowSec, online);
  return [...own, ...tripReminders(status.trips, selfLeads), ...team].slice(0, REMINDERS_MAX);
}
