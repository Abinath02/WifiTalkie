/**
 * Shift report (ADR-065): what the next shift must know, as plain text. Written from the signed
 * chat log, so nobody has to remember it. Pure: the caller gives the messages and the time.
 */
import { parseSosText, sosDisplayText } from '../sos/sosText';
import {
  HURT_END_TEXT,
  casualtyText,
  casualtyNow,
  deriveCasualties,
  openCasualties,
  type Casualty,
} from './casualties';
import { dangerText, deriveDangers, openDangers, type Danger } from './dangers';
import {
  deriveHeadcount,
  type FieldMember,
  type FieldMessageLike,
  type FieldStatus,
  type HeadcountState,
} from './fieldStatus';
import {
  cleanField,
  conditionText,
  fieldDisplayText,
  formatClock,
  parseFieldText,
} from './fieldText';
import { deriveJobs, jobText, openJobs, type Job } from './jobs';
import { supplyText } from './supplies';
import { isLate } from './trips';

export const REPORT_HOURS: readonly number[] = [8, 12, 24];
export const REPORT_NOTE_MAX = 500;

export interface ShiftReportInput {
  messages: readonly FieldMessageLike[];
  members: readonly FieldMember[];
  status: FieldStatus;
  fromSec: number;
  nowSec: number;
  note: string;
  /** Older messages of this time were not read. */
  cut: boolean;
}

function section(title: string, lines: readonly string[]): string[] {
  return ['', title, ...lines.map((l) => `- ${l}`)];
}

export function shiftReport(input: ShiftReportInput): string {
  const { messages, members, status, fromSec, nowSec } = input;
  const clock = (sec: number) => formatClock(sec, nowSec);
  const names = new Map(members.map((m) => [m.peerIdHex.toLowerCase(), m.name]));
  const leaders = new Set(members.filter((m) => m.leads).map((m) => m.peerIdHex.toLowerCase()));
  const nameOf = (m: FieldMessageLike) =>
    names.get(m.authorPeerId.toLowerCase()) ?? m.authorName ?? m.authorPeerId.slice(0, 8);
  const during = messages
    .filter((m) => m.claimedAt >= fromSec)
    .sort((a, b) => a.claimedAt - b.claimedAt || a.seq - b.seq);

  const alarms: string[] = [];
  const trips = new Set<string>();
  let rolls = 0;
  for (const m of during) {
    if (parseSosText(m.text) !== null) {
      alarms.push(`${clock(m.claimedAt)} ${nameOf(m)}: ${sosDisplayText(m.text)}`);
      continue;
    }
    const s = parseFieldText(m.text);
    if (
      (s?.kind === 'checkIn' && s.state === 'help') ||
      (s?.kind === 'out' && names.has(m.authorPeerId.toLowerCase()))
    )
      alarms.push(`${clock(m.claimedAt)} ${nameOf(m)}: ${fieldDisplayText(m.text)}`);
    else if (s?.kind === 'trip') trips.add(`${m.authorPeerId.toLowerCase()}:${s.id}`);
    else if (s?.kind === 'roll' && leaders.has(m.authorPeerId.toLowerCase())) rolls += 1;
  }

  const dangerLine = (d: Danger) =>
    `${d.level === 'stop' ? 'KEEP OUT: ' : ''}${dangerText(d)} (${d.name}, ${clock(d.at)})`;
  const all = deriveDangers(messages, members);
  // The status also knows dangers from before the messages that were read.
  const keyOf = (d: Danger) => `${d.peerIdHex.toLowerCase()}:${d.id}`;
  const known = new Set(all.map(keyOf));
  const open = openDangers([...all, ...status.dangers.filter((d) => !known.has(keyOf(d)))]);
  const fixed = all
    .flatMap((d) => (d.fixed !== null && d.fixed.at >= fromSec ? [{ d, fixed: d.fixed }] : []))
    .sort((a, b) => a.fixed.at - b.fixed.at)
    .map(({ d, fixed: f }) => `${dangerText(d)} (${f.by}, ${clock(f.at)})`);
  // Reported before the messages that were read: the leader's message still names it.
  const ids = new Set(all.map((d) => d.id));
  for (const m of during) {
    const s = parseFieldText(m.text);
    if (s?.kind !== 'dangerEnd' || ids.has(s.id)) continue;
    if (!leaders.has(m.authorPeerId.toLowerCase())) continue;
    ids.add(s.id);
    fixed.push(`${fieldDisplayText(m.text)} (${nameOf(m)}, ${clock(m.claimedAt)})`);
  }
  const jobs = deriveJobs(messages, members);
  const jobKey = (j: Job) => `${j.peerIdHex.toLowerCase()}:${j.id}`;
  const knownJobs = new Set(jobs.map(jobKey));
  const todo = openJobs([...jobs, ...status.jobs.filter((j) => !knownJobs.has(jobKey(j)))]);
  const jobLine = (j: Job) => {
    const who =
      j.doers.length > 0
        ? `on it: ${j.doers.map((d) => d.name).join(', ')}`
        : j.forPerson !== null
          ? `for ${j.forPerson.name}, not started`
          : 'nobody yet';
    return `${j.urgent ? 'NOW: ' : ''}${jobText(j)} (${j.name}, ${clock(j.at)}; ${who})`;
  };
  const done = jobs
    .flatMap((j) => (j.closed?.done && j.closed.at >= fromSec ? [{ j, end: j.closed }] : []))
    .sort((a, b) => a.end.at - b.end.at)
    .map(({ j, end }) => {
      // A leader may close a job that others did: name them, not only the leader.
      const by = j.doers.map((d) => d.name);
      const who = by.length === 0 || by.includes(end.by) ? [] : [`closed by ${end.by}`];
      return `${jobText(j)} (${[...(by.length > 0 ? by : [end.by]), ...who].join(', ')}, ${clock(end.at)})`;
    });
  // Asked before the messages that were read: the message still names the job.
  const jobIds = new Set(jobs.map((j) => j.id));
  for (const m of during) {
    const s = parseFieldText(m.text);
    if (s?.kind !== 'jobMove' || s.move !== 'done' || jobIds.has(s.id)) continue;
    jobIds.add(s.id);
    done.push(`${fieldDisplayText(m.text)} (${nameOf(m)}, ${clock(m.claimedAt)})`);
  }
  const cards = deriveCasualties(messages, members);
  const cardKey = (c: Casualty) => `${c.peerIdHex.toLowerCase()}:${c.id}`;
  const knownCards = new Set(cards.map(cardKey));
  const hurt = [
    ...openCasualties([...cards, ...status.hurt.filter((c) => !knownCards.has(cardKey(c)))]),
    ...cards
      .filter((c) => c.closed !== null && c.closed.at >= fromSec)
      .sort((a, b) => a.hurtAt - b.hurtAt),
  ];
  // Only what the next shift needs. The details of a hurt person stay on the card.
  const hurtLine = (c: Casualty) => {
    const state = c.closed === null ? conditionText(casualtyNow(c)) : '';
    const end =
      c.closed === null
        ? `STILL HERE${state ? `: ${state}` : ''}`
        : `${HURT_END_TEXT[c.closed.how]} ${clock(c.closed.at)}`;
    return `${clock(c.hurtAt)} ${casualtyText(c)} (${c.name}; ${end})`;
  };
  // Written before the messages that were read: the closing message still names the person.
  const cardIds = new Set(cards.map((c) => c.id));
  const hurtBefore: string[] = [];
  for (const m of during) {
    const s = parseFieldText(m.text);
    if (s?.kind !== 'hurtEnd' || cardIds.has(s.id)) continue;
    cardIds.add(s.id);
    hurtBefore.push(`${fieldDisplayText(m.text)} (${nameOf(m)}, ${clock(m.claimedAt)})`);
  }
  const short = status.supplies.filter((s) => s.level !== 'ok');
  const people = status.trips.reduce((n, t) => n + t.people, 0);
  // A finished roll call says nothing now, so count the last check-ins.
  const count = deriveHeadcount(
    { ...status, roll: null },
    members,
    status.site?.site.checkInMin ?? 0,
    nowSec
  );
  const named = (state: HeadcountState) =>
    count.rows.flatMap((r) =>
      r.state === state && r.at !== null ? [`${r.name} (${clock(r.at)})`] : []
    );
  const never = count.rows.filter((r) => r.at === null).map((r) => r.name);
  const group = (label: string, list: string[]) =>
    list.length === 0 ? [] : [`${label}: ${list.join(', ')}`];
  const note = cleanField(input.note, REPORT_NOTE_MAX, true);

  return [
    'WifiTalkie shift report',
    `${clock(fromSec)} to ${clock(nowSec)}, made ${formatClock(nowSec, 0)}`,
    ...section(`Hurt people: ${hurt.length + hurtBefore.length}`, [
      ...hurt.map(hurtLine),
      ...hurtBefore,
    ]),
    ...section(`Open dangers: ${open.length}`, open.map(dangerLine)),
    ...section(`Dangers that are over: ${fixed.length}`, fixed),
    ...section(`Open jobs: ${todo.length}`, todo.map(jobLine)),
    ...section(`Jobs done: ${done.length}`, done),
    ...(status.supplies.length === 0
      ? []
      : section(
          `Supplies that run low: ${short.length} of ${status.supplies.length}`,
          short.map((s) => {
            const left =
              s.level === 'out' ? 'NOTHING LEFT' : `low${s.amount ? `, ${s.amount}` : ''}`;
            return `${supplyText(s)}: ${left} (${s.name}, ${clock(s.at)})`;
          })
        )),
    ...section(
      `Still out: ${people} ${people === 1 ? 'person' : 'people'}`,
      status.trips.map(
        (t) =>
          `${t.name}${t.place ? ` · ${t.place}` : ''}, ${t.people} ${t.people === 1 ? 'person' : 'people'}, back by ${clock(t.backAt)}${isLate(t, nowSec) ? ' (LATE)' : ''}`
      )
    ),
    ...section('People at their last check-in', [
      ...group('Need help', named('help')),
      ...group('OK', named('ok')),
      ...group('Late', named('late')),
      ...group('Never checked in', never),
      ...group('Off duty', named('off')),
    ]),
    ...section(`SOS, calls for help and evacuations: ${alarms.length}`, alarms),
    '',
    `Trips: ${trips.size}. Roll calls: ${rolls}.`,
    ...(note === '' ? [] : ['', 'Notes for the next shift', note]),
    '',
    'This is what reached this device over Wi-Fi. Times come from each phone.',
    ...(input.cut ? ['There were too many messages: the oldest ones are missing here.'] : []),
  ].join('\n');
}
