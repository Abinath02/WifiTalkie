/**
 * Site board of the web console (ADR-066): who needs help, who is out, what is dangerous, and the
 * shift report. Shared by the laptop hub and a phone serving the console. The person at the
 * browser acts as the serving device, so what they may do follows that device's role.
 */
import {
  DANGER_WORDS,
  casualtyText,
  handoverText,
  isCheckDue,
  isSerious,
  JOB_WORDS,
  REPORT_HOURS,
  SUPPLY_WORDS,
  deriveHeadcount,
  isLate,
  jobText,
  moreJob,
  supplyText,
  tripBoard,
  tripsAt,
  canEndEvacuation,
  dangersAt,
  evacuationText,
  keepOutAt,
  dangerText,
  type DangerLevel,
  type FieldMember,
  type FieldStatus,
  type HeadcountState,
  type SupplyLevel,
} from '../core/fields';
import {
  dangerAge,
  dangerBoardTitle,
  headcountRowText,
  headcountTitle,
  hurtBoardTitle,
  hurtStateText,
  jobBoardTitle,
  jobStateText,
  notOutText,
  supplyBoardTitle,
  supplyRowText,
  tripBoardTitle,
  tripRowText,
} from '../ui/components/fieldView';

import type { FieldWatcher } from './fieldWatcher';

export interface ConsoleFieldSource {
  current(): { status: FieldStatus; members: readonly FieldMember[] };
  actions: Pick<
    FieldWatcher,
    | 'startRollCall'
    | 'endRollCall'
    | 'startEvacuation'
    | 'endEvacuation'
    | 'checkIn'
    | 'reportDanger'
    | 'endDanger'
    | 'endTrip'
    | 'askJob'
    | 'moveJob'
    | 'closeHurt'
    | 'saveSupply'
    | 'removeSupply'
    | 'askForSupply'
    | 'report'
  >;
}

export interface ConsoleFieldState {
  /** The serving device is an admin or supervisor. */
  canLead: boolean;
  /** Laptop hub only: a phone's owner may be somewhere else than the person at the browser. */
  canCheckIn: boolean;
  /** What somebody should look at now, the most urgent first. */
  attention: string[];
  /** `out`: everybody must leave (ADR-071). */
  roll: { by: string; at: number; out: { text: string; canEnd: boolean } | null } | null;
  /** Where people meet, from the site info. */
  meet: string;
  headcount: {
    title: string;
    rows: { name: string; isSelf: boolean; state: HeadcountState; text: string }[];
  };
  trips: {
    title: string;
    rows: {
      id: string;
      name: string;
      place: string;
      text: string;
      late: boolean;
      dangers: string[];
      canClose: boolean;
    }[];
  };
  dangers: {
    title: string;
    rows: {
      id: string;
      what: string;
      place: string;
      level: DangerLevel;
      text: string;
      /** Who is out at that place now. */
      here: string[];
      canClose: boolean;
    }[];
    /** Usual dangers of the team's field, to tap instead of typing. */
    words: string[];
  };
  hurt: {
    title: string;
    rows: {
      id: string;
      title: string;
      text: string;
      /** How the person is, and when somebody last looked. */
      state: string;
      warn: boolean;
      /** What to tell the ambulance crew. */
      handover: string;
      canClose: boolean;
    }[];
  };
  jobs: {
    title: string;
    rows: {
      id: string;
      what: string;
      place: string;
      urgent: boolean;
      text: string;
      /** Who is on it. */
      state: string;
      /** Nobody is on it yet. */
      free: boolean;
      /** "Keep out" at that place. */
      dangers: string[];
      canClose: boolean;
    }[];
    words: string[];
    /** Whom a leader can choose. Empty for others. */
    people: { id: string; name: string }[];
  };
  supplies: {
    title: string;
    rows: {
      id: string;
      what: string;
      place: string;
      amount: string;
      level: SupplyLevel;
      /** Where, who said so, and when. */
      text: string;
      /** The state of the job that asks for more, '' without one. */
      asked: string;
    }[];
    words: string[];
  };
  site: { lines: { label: string; text: string }[]; by: string; at: number } | null;
  reportHours: number[];
}

export type ConsoleFieldReply =
  { ok: true; report?: string } | { ok: false; error: string; denied?: true };

/** "A, B, C and 4 more" */
function nameList(names: readonly string[], max = 3): string {
  return names.length <= max + 1
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

export function consoleFieldState(
  src: ConsoleFieldSource,
  kind: 'laptop' | 'phone',
  nowSec: number
): ConsoleFieldState {
  const { status, members } = src.current();
  const canLead = members.some((m) => m.isSelf && m.leads);
  const site = status.site?.site ?? null;
  const count = deriveHeadcount(status, members, site?.checkInMin ?? 0, nowSec);
  const board = tripBoard(status.trips, nowSec);

  // The laptop is no person: nobody has to go and look for it.
  const people = count.rows.filter((r) => !(kind === 'laptop' && r.isSelf));
  const named = (state: HeadcountState) =>
    people.filter((r) => r.state === state).map((r) => r.name);
  const attention: string[] = [];
  const roll = status.roll;
  if (roll?.out) {
    const what = evacuationText(roll);
    attention.push(`EVERYBODY OUT${what === '' ? '' : `: ${what}`}`);
    const inside = notOutText({ ...count, rows: people });
    if (inside !== '') attention.push(inside);
  }
  const help = named('help');
  if (help.length > 0) attention.push(`Needs help: ${nameList(help)}`);
  if (status.hurt.length > 0) attention.push(`Hurt: ${nameList(status.hurt.map(casualtyText))}`);
  for (const t of board.trips.filter((x) => isLate(x, nowSec)))
    attention.push(`Not back yet: ${t.name}${t.place ? `, ${t.place}` : ''}`);
  const missing = named('missing');
  if (missing.length > 0 && !roll?.out)
    attention.push(`No answer to the roll call: ${nameList(missing)}`);
  const waiting = status.jobs.filter((j) => j.urgent && j.doers.length === 0);
  if (waiting.length > 0) attention.push(`Nobody does it yet: ${nameList(waiting.map(jobText))}`);
  const empty = status.supplies.filter((s) => s.level === 'out');
  if (empty.length > 0) attention.push(`Nothing left: ${nameList(empty.map(supplyText))}`);
  const late = named('late');
  if (late.length > 0) attention.push(`Check-in is late: ${nameList(late)}`);

  const lines: { label: string; text: string }[] = [];
  if (site !== null) {
    if (site.emergencyPhone) lines.push({ label: 'Emergency', text: site.emergencyPhone });
    if (site.meetingPoint) lines.push({ label: 'Meeting point', text: site.meetingPoint });
    if (site.medical) lines.push({ label: 'Medical', text: site.medical });
    if (site.checkInMin > 0)
      lines.push({ label: 'Check in', text: `every ${site.checkInMin} min` });
    if (site.notes) lines.push({ label: 'Notes', text: site.notes });
  }

  return {
    canLead,
    canCheckIn: kind === 'laptop' && members.some((m) => m.isSelf),
    attention,
    roll:
      roll === null
        ? null
        : {
            by: roll.startedBy,
            at: roll.startedAt,
            out:
              roll.out === null
                ? null
                : { text: evacuationText(roll), canEnd: canEndEvacuation(roll, members) },
          },
    meet: site?.meetingPoint ?? '',
    headcount: {
      title: headcountTitle(count, roll !== null, roll?.out != null),
      rows: count.rows.map((r) => ({
        name: r.name,
        isSelf: r.isSelf,
        state: r.state,
        text: headcountRowText(r, nowSec, roll?.out != null),
      })),
    },
    trips: {
      title: tripBoardTitle(board),
      rows: board.trips.map((t) => ({
        id: t.id,
        name: t.name,
        place: t.place,
        text: tripRowText(t, nowSec),
        late: isLate(t, nowSec),
        dangers: dangersAt(status.dangers, t.place).map(dangerText),
        // "Back and safe" for themselves is only for the person who was out.
        canClose: canLead && !t.isSelf,
      })),
    },
    dangers: {
      title: dangerBoardTitle(status.dangers),
      rows: status.dangers.map((d) => ({
        id: d.id,
        what: d.what,
        place: d.place,
        level: d.level,
        text: `${d.name}, ${dangerAge(d.at, nowSec)}`,
        here: tripsAt(status.trips, d).map((t) => t.name),
        canClose: canLead || d.isSelf,
      })),
      words: [...DANGER_WORDS[site?.field ?? 'general']],
    },
    hurt: {
      title: hurtBoardTitle(status.hurt),
      rows: status.hurt.map((c) => ({
        id: c.id,
        title: casualtyText(c),
        text: `${c.who === '' ? '' : `${c.who} · `}${c.name}`,
        state: hurtStateText(c, nowSec),
        warn: isSerious(c) || isCheckDue(c, nowSec),
        handover: handoverText(c, nowSec),
        canClose: canLead || c.isSelf,
      })),
    },
    jobs: {
      title: jobBoardTitle(status.jobs),
      rows: status.jobs.map((j) => ({
        id: j.id,
        what: j.what,
        place: j.place,
        urgent: j.urgent,
        text: `${j.name}, ${dangerAge(j.at, nowSec)}`,
        state: jobStateText(j),
        free: j.doers.length === 0,
        dangers: keepOutAt(status.dangers, j.place).map(dangerText),
        canClose: canLead || j.isSelf,
      })),
      words: [...JOB_WORDS[site?.field ?? 'general']],
      people: canLead
        ? members.filter((m) => !m.isSelf).map((m) => ({ id: m.peerIdHex, name: m.name }))
        : [],
    },
    supplies: {
      title: supplyBoardTitle(status.supplies),
      rows: status.supplies.map((s) => {
        const job = moreJob(status.jobs, s);
        return {
          id: s.id,
          what: s.what,
          place: s.place,
          amount: s.amount,
          level: s.level,
          text: supplyRowText(s, nowSec),
          asked: job === undefined ? '' : jobStateText(job),
        };
      }),
      words: [...SUPPLY_WORDS[site?.field ?? 'general']],
    },
    site: status.site === null ? null : { lines, by: status.site.by, at: status.site.at },
    reportHours: [...REPORT_HOURS],
  };
}

const LEADERS_ONLY = {
  ok: false,
  error: 'Only an admin or supervisor can do that.',
  denied: true,
} as const;

/** One button press on the site board. `body` comes from the network: trust nothing in it. */
export async function consoleFieldAction(
  src: ConsoleFieldSource,
  kind: 'laptop' | 'phone',
  body: Record<string, unknown>
): Promise<ConsoleFieldReply> {
  const { status, members } = src.current();
  const canLead = members.some((m) => m.isSelf && m.leads);
  const str = (k: string) => (typeof body[k] === 'string' ? body[k] : '');
  const reply = (error: string | null): ConsoleFieldReply =>
    error === null ? { ok: true } : { ok: false, error };

  switch (body.do) {
    case 'danger': {
      const level = body.level;
      if (level !== 'care' && level !== 'stop')
        return { ok: false, error: 'Choose "Take care" or "Keep out".' };
      return reply(await src.actions.reportDanger(str('what'), str('place'), level));
    }
    case 'safe': {
      const d = status.dangers.find((x) => x.id === body.id);
      if (d === undefined) return { ok: false, error: 'That danger is already over.' };
      if (!canLead && !d.isSelf) return LEADERS_ONLY;
      return reply(await src.actions.endDanger(d.id));
    }
    case 'back': {
      if (!canLead) return LEADERS_ONLY;
      const t = status.trips.find((x) => x.id === body.id);
      if (t === undefined) return { ok: false, error: 'That trip is already over.' };
      if (t.isSelf) return { ok: false, error: 'That person says so on the phone.' };
      return reply(await src.actions.endTrip(t.id));
    }
    case 'job': {
      const who = str('for');
      if (who !== '' && !canLead) return LEADERS_ONLY;
      const { urgent } = body;
      if (typeof urgent !== 'boolean') return { ok: false, error: 'Choose when.' };
      return reply(
        await src.actions.askJob(str('what'), str('place'), urgent, who === '' ? null : who)
      );
    }
    case 'jobDone':
    case 'jobCancel': {
      const j = status.jobs.find((x) => x.id === body.id);
      if (j === undefined) return { ok: false, error: 'That job is already closed.' };
      if (!canLead && !j.isSelf) return LEADERS_ONLY;
      return reply(await src.actions.moveJob(j.id, body.do === 'jobDone' ? 'done' : 'cancel'));
    }
    // Like on the phones, anyone can say what is left (ADR-074).
    case 'supply': {
      const { level } = body;
      if (level !== 'ok' && level !== 'low' && level !== 'out')
        return { ok: false, error: 'Choose how much is left.' };
      const id = str('id');
      return reply(
        await src.actions.saveSupply(id === '' ? null : id, {
          what: str('what'),
          place: str('place'),
          amount: str('amount'),
          level,
        })
      );
    }
    case 'supplyGone':
      return reply(await src.actions.removeSupply(str('id')));
    case 'supplyAsk':
      return reply(await src.actions.askForSupply(str('id')));
    case 'handed':
    case 'well': {
      const c = status.hurt.find((x) => x.id === body.id);
      if (c === undefined) return { ok: false, error: 'That card is already closed.' };
      if (!canLead && !c.isSelf) return LEADERS_ONLY;
      return reply(await src.actions.closeHurt(c.id, body.do));
    }
    case 'out':
      return reply(await src.actions.startEvacuation(str('why'), str('meet')));
    case 'outEnd':
      return reply(await src.actions.endEvacuation());
    case 'roll':
      return canLead ? reply(await src.actions.startRollCall()) : LEADERS_ONLY;
    case 'rollEnd':
      return canLead ? reply(await src.actions.endRollCall()) : LEADERS_ONLY;
    case 'checkIn': {
      if (kind !== 'laptop') return { ok: false, error: 'Check in on the phone.' };
      if (body.state !== 'ok' && body.state !== 'off') return { ok: false, error: 'Bad state' };
      return reply(await src.actions.checkIn(body.state));
    }
    case 'report': {
      if (!canLead) return LEADERS_ONLY;
      const hours = REPORT_HOURS.find((h) => h === body.hours);
      if (hours === undefined) return { ok: false, error: 'Bad hours' };
      const report = await src.actions.report(hours, str('note'));
      return report === null ? { ok: false, error: 'Join a team first.' } : { ok: true, report };
    }
    default:
      return { ok: false, error: 'Unknown action' };
  }
}
