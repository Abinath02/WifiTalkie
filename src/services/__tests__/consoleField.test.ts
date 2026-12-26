import { deriveFieldStatus, encodeFieldText, type FieldSignal } from '../../core/fields';
import { MemberRole } from '../../core/identity';
import type { PublicMember } from '../chat';
import { consoleFieldAction, consoleFieldState, type ConsoleFieldSource } from '../consoleField';
import { toFieldMember } from '../fieldWatcher';

const HUB = '01'.repeat(32);
const RAVI = '0c'.repeat(32);
const MALA = 'fe'.repeat(32);
const NOW = 1_800_000_000;

const member = (peerIdHex: string, name: string, role: number, isSelf = false) =>
  toFieldMember({
    peerIdHex,
    shortIdHex: peerIdHex.slice(0, 16),
    name,
    role,
    isSelf,
  } as PublicMember);

let seq = 0;
const say = (author: string, minAgo: number, s: FieldSignal) => ({
  authorPeerId: author,
  authorName: null,
  seq: ++seq,
  claimedAt: NOW - minAgo * 60,
  text: encodeFieldText(s, NOW),
});

function make(messages: ReturnType<typeof say>[], hubRole: number = MemberRole.MEMBER) {
  const members = [
    member(HUB, 'Base', hubRole, true),
    member(RAVI, 'Ravi', MemberRole.MEMBER),
    member(MALA, 'Mala', MemberRole.ADMIN),
  ];
  const calls: unknown[][] = [];
  const log =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return null;
    };
  const src: ConsoleFieldSource = {
    current: () => ({ status: deriveFieldStatus(messages, members, NOW), members }),
    actions: {
      startRollCall: log('roll'),
      endRollCall: log('rollEnd'),
      startEvacuation: log('out'),
      endEvacuation: log('outEnd'),
      checkIn: log('checkIn'),
      reportDanger: log('danger'),
      endDanger: log('safe'),
      endTrip: log('back'),
      askJob: log('job'),
      moveJob: log('move'),
      closeHurt: log('hurt'),
      saveSupply: log('supply'),
      removeSupply: log('gone'),
      askForSupply: log('ask'),
      report: async (hours, note) => {
        calls.push(['report', hours, note]);
        return 'the report';
      },
    },
  };
  return { src, calls };
}

const SITE = {
  field: 'mine',
  emergencyPhone: '112',
  meetingPoint: 'Gate',
  medical: '',
  notes: '',
  checkInMin: 60,
} as const;

const DAY = () => [
  say(MALA, 300, { kind: 'site', site: SITE }),
  say(MALA, 10, { kind: 'checkIn', state: 'ok', rollId: null }),
  say(RAVI, 200, { kind: 'trip', id: 'aaaaaaaa', backAt: NOW - 3600, place: 'Shaft 2', people: 3 }),
  say(RAVI, 200, { kind: 'checkIn', state: 'ok', rollId: null }),
  say(RAVI, 30, {
    kind: 'danger',
    id: 'bbbbbbbb',
    level: 'stop',
    what: 'Gas',
    place: 'shaft 2, east',
  }),
];

describe('consoleFieldState', () => {
  it('shows who is late, what is dangerous there, and the site info', () => {
    const s = consoleFieldState(make(DAY()).src, 'laptop', NOW);
    expect(s.attention).toEqual(['Not back yet: Ravi, Shaft 2', 'Check-in is late: Ravi']);
    expect(s.trips.title).toBe('3 people · 1 late');
    expect(s.trips.rows).toEqual([
      {
        id: 'aaaaaaaa',
        name: 'Ravi',
        place: 'Shaft 2',
        text: 'late by 1 h · 3 people',
        late: true,
        dangers: ['Gas · shaft 2, east'],
        canClose: false,
      },
    ]);
    expect(s.dangers.rows[0]).toMatchObject({ level: 'stop', here: ['Ravi'], canClose: false });
    expect(s.dangers.words).toContain('Loose rock');
    expect(s.site?.lines).toEqual([
      { label: 'Emergency', text: '112' },
      { label: 'Meeting point', text: 'Gate' },
      { label: 'Check in', text: 'every 60 min' },
    ]);
    expect(s.canLead).toBe(false);
  });

  it('never sends anyone to look for the laptop, but a phone has an owner', () => {
    const { src } = make([say(MALA, 5, { kind: 'roll', id: 'cccccccc' })]);
    expect(consoleFieldState(src, 'laptop', NOW).attention).toEqual([
      'No answer to the roll call: Ravi',
    ]);
    expect(consoleFieldState(src, 'phone', NOW).attention).toEqual([
      'No answer to the roll call: Base, Ravi',
    ]);
    expect(consoleFieldState(src, 'laptop', NOW).canCheckIn).toBe(true);
    expect(consoleFieldState(src, 'phone', NOW).canCheckIn).toBe(false);
  });

  it('puts calls for help first', () => {
    const { src } = make([
      ...DAY(),
      say(MALA, 1, { kind: 'checkIn', state: 'help', rollId: null }),
    ]);
    expect(consoleFieldState(src, 'laptop', NOW).attention[0]).toBe('Needs help: Mala');
  });

  it('is empty without a team', () => {
    const src: ConsoleFieldSource = {
      ...make([]).src,
      current: () => ({ status: deriveFieldStatus([], [], NOW), members: [] }),
    };
    const s = consoleFieldState(src, 'laptop', NOW);
    expect(s).toMatchObject({ canLead: false, canCheckIn: false, attention: [], site: null });
  });
});

describe('supplies on the console (ADR-074)', () => {
  const stock = (by: string, id: string, level: 'ok' | 'low' | 'out', what: string) =>
    say(by, 20, { kind: 'stock', id, level, what, place: 'Gate', amount: '5 l', after: 0 });

  it('shows what is left, and an empty one in the attention list', () => {
    const messages = [
      ...DAY(),
      stock(RAVI, '000000b1', 'low', 'Fuel'),
      stock(HUB, '000000b2', 'out', 'Water'),
      say(MALA, 5, {
        kind: 'job',
        id: '000000a9',
        urgent: true,
        what: 'Bring more: Water',
        place: 'Gate',
        forPeer: null,
      }),
    ];
    const s = consoleFieldState(make(messages).src, 'laptop', NOW);
    expect(s.attention).toContain('Nothing left: Water · Gate');
    expect(s.supplies.title).toBe('2 items · 1 empty · 1 low');
    expect(s.supplies.rows).toMatchObject([
      { what: 'Water', level: 'out', amount: '', asked: 'Nobody yet' },
      { what: 'Fuel', level: 'low', amount: '5 l', asked: '', text: 'Gate · Ravi, 20 min ago' },
    ]);
    expect(s.supplies.words).toContain('Self-rescuers');
  });

  it('lets anyone at the browser change it, but trusts nothing', async () => {
    const m = make([]);
    const act = (body: Record<string, unknown>) => consoleFieldAction(m.src, 'phone', body);
    const item = { what: 'Water', place: 'Gate', amount: '5 l', level: 'low' };
    expect(await act({ do: 'supply', id: '', ...item })).toEqual({ ok: true });
    expect(await act({ do: 'supply', id: '000000b1', ...item })).toEqual({ ok: true });
    expect(await act({ do: 'supplyGone', id: '000000b1' })).toEqual({ ok: true });
    expect(await act({ do: 'supplyAsk', id: '000000b1' })).toEqual({ ok: true });
    expect(await act({ do: 'supply', ...item, level: 'gone' })).toMatchObject({ ok: false });
    expect(m.calls).toEqual([
      ['supply', null, item],
      ['supply', '000000b1', item],
      ['gone', '000000b1'],
      ['ask', '000000b1'],
    ]);
  });
});

describe('jobs on the console (ADR-067)', () => {
  const ask = (by: string, id: string, urgent: boolean, forPeer: string | null = null) =>
    say(by, 20, { kind: 'job', id, urgent, what: 'Bring water', place: 'Shaft 2', forPeer });
  const take = (by: string, id: string) => say(by, 10, { kind: 'jobMove', id, move: 'take' });

  it('shows them, and says when nobody does an urgent one', () => {
    const jobs = [ask(MALA, '000000a1', true), ask(HUB, '000000a2', false), take(RAVI, '000000a2')];
    const s = consoleFieldState(make([...DAY(), ...jobs]).src, 'laptop', NOW);
    expect(s.attention).toContain('Nobody does it yet: Bring water · Shaft 2');
    expect(s.jobs.title).toBe('2 open · 1 nobody yet');
    expect(s.jobs.rows).toMatchObject([
      { urgent: true, free: true, state: 'Nobody yet', canClose: false },
      { urgent: false, free: false, state: 'Ravi is on it', canClose: true },
    ]);
    expect(s.jobs.rows[0].dangers).toEqual(['Gas · shaft 2, east']);
    expect(s.jobs.words).toContain('Check the air');
    expect(s.jobs.people).toEqual([]);
    const taken = make([...jobs, take(RAVI, '000000a1')], MemberRole.ADMIN).src;
    const led = consoleFieldState(taken, 'laptop', NOW);
    expect(led.attention).toEqual([]);
    expect(led.jobs.people.map((p) => p.name)).toEqual(['Ravi', 'Mala']);
  });

  it('lets anyone ask, and only the asker or a leader close', async () => {
    const jobs = [ask(MALA, '000000a1', true), ask(HUB, '000000a2', false)];
    const member = make(jobs);
    const act = (m: typeof member, body: Record<string, unknown>) =>
      consoleFieldAction(m.src, 'laptop', body);
    const job = { do: 'job', what: 'Fuel', place: 'Gate', urgent: true, for: '' };
    expect(await act(member, job)).toEqual({ ok: true });
    expect(await act(member, { do: 'jobDone', id: '000000a2' })).toEqual({ ok: true });
    for (const body of [
      { ...job, for: RAVI },
      { do: 'jobDone', id: '000000a1' },
      { do: 'jobCancel', id: '000000a1' },
    ])
      expect(await act(member, body)).toMatchObject({ denied: true });
    for (const body of [
      { ...job, urgent: 'yes' },
      { do: 'jobDone', id: 'gone' },
    ])
      expect(await act(member, body)).toMatchObject({ ok: false });
    expect(member.calls).toEqual([
      ['job', 'Fuel', 'Gate', true, null],
      ['move', '000000a2', 'done'],
    ]);
    const leader = make(jobs, MemberRole.SUPERVISOR);
    await act(leader, { ...job, for: RAVI });
    await act(leader, { do: 'jobCancel', id: '000000a1' });
    expect(leader.calls).toEqual([
      ['job', 'Fuel', 'Gate', true, RAVI],
      ['move', '000000a1', 'cancel'],
    ]);
  });
});

describe('everybody out on the console (ADR-071)', () => {
  it('comes first, with who is not out and where they are', () => {
    const list = [
      ...DAY(),
      say(MALA, 5, { kind: 'out', id: 'eeeeeeee', why: 'Gas', meet: 'Gate' }),
      say(MALA, 4, { kind: 'checkIn', state: 'ok', rollId: 'eeeeeeee' }),
    ];
    const s = consoleFieldState(make(list).src, 'laptop', NOW);
    expect(s.attention.slice(0, 2)).toEqual([
      'EVERYBODY OUT: Gas · go to Gate',
      'Not out yet: Ravi (Shaft 2, 3 people)',
    ]);
    expect(s.attention.join()).not.toMatch(/roll call/);
    expect(s.roll?.out).toEqual({ text: 'Gas · go to Gate', canEnd: false });
    expect(s.headcount.title).toBe('1 of 3 out');
    expect(s.headcount.rows.map((r) => r.text)).toContain('No answer · Shaft 2 · 3 people');
    expect(s.headcount.rows.map((r) => r.text)).toContainEqual(expect.stringMatching(/^Out · /));
    expect(s.meet).toBe('Gate');
  });

  it('can be called and ended there', async () => {
    const m = make(DAY());
    await consoleFieldAction(m.src, 'laptop', { do: 'out', why: 'Fire', meet: 7 });
    await consoleFieldAction(m.src, 'laptop', { do: 'outEnd' });
    expect(m.calls).toEqual([['out', 'Fire', ''], ['outEnd']]);
  });
});

describe('hurt people on the console (ADR-070)', () => {
  const card = say(RAVI, 20, {
    kind: 'hurt',
    id: 'dddddddd',
    at: NOW - 1800,
    what: 'Fell',
    place: 'Block B',
    who: 'Man, about 40',
    injuries: '',
    check: { awake: 'A', breathing: 'ok', seen: '', did: '' },
  });

  it('shows them first, with the handover', () => {
    const s = consoleFieldState(make([...DAY(), card]).src, 'laptop', NOW);
    expect(s.attention[0]).toBe('Hurt: Fell · Block B');
    expect(s.hurt.rows).toEqual([
      {
        id: 'dddddddd',
        title: 'Fell · Block B',
        text: 'Man, about 40 · Ravi',
        state: 'Awake and clear, breathing normally · checked 20 min ago, check again',
        warn: true,
        handover: expect.stringContaining('What happened: Fell'),
        canClose: false,
      },
    ]);
  });

  it('lets only a leader or the writer close', async () => {
    const m = make([card]);
    expect(
      await consoleFieldAction(m.src, 'laptop', { do: 'handed', id: 'dddddddd' })
    ).toMatchObject({ denied: true });
    const a = make([card], MemberRole.ADMIN);
    expect(await consoleFieldAction(a.src, 'laptop', { do: 'well', id: 'x' })).toEqual({
      ok: false,
      error: 'That card is already closed.',
    });
    expect(await consoleFieldAction(a.src, 'laptop', { do: 'handed', id: 'dddddddd' })).toEqual({
      ok: true,
    });
    expect(m.calls).toEqual([]);
    expect(a.calls).toEqual([['hurt', 'dddddddd', 'handed']]);
  });
});

describe('consoleFieldAction', () => {
  it('lets a member hub warn the team, and nothing that needs a leader', async () => {
    const { src, calls } = make(DAY());
    const act = (body: Record<string, unknown>) => consoleFieldAction(src, 'laptop', body);
    expect(await act({ do: 'danger', what: 'Fire', place: '', level: 'care' })).toEqual({
      ok: true,
    });
    for (const body of [
      { do: 'roll' },
      { do: 'rollEnd' },
      { do: 'back', id: 'aaaaaaaa' },
      { do: 'safe', id: 'bbbbbbbb' },
      { do: 'report', hours: 12 },
    ]) {
      expect(await act(body)).toMatchObject({ ok: false, denied: true });
    }
    expect(calls).toEqual([['danger', 'Fire', '', 'care']]);
  });

  it('lets a leading hub close trips and dangers and make the report', async () => {
    const { src, calls } = make(DAY(), MemberRole.SUPERVISOR);
    const act = (body: Record<string, unknown>) => consoleFieldAction(src, 'laptop', body);
    await act({ do: 'back', id: 'aaaaaaaa' });
    await act({ do: 'safe', id: 'bbbbbbbb' });
    await act({ do: 'roll' });
    expect(await act({ do: 'report', hours: 8, note: 'Pump 2 is off' })).toEqual({
      ok: true,
      report: 'the report',
    });
    expect(calls).toEqual([
      ['back', 'aaaaaaaa'],
      ['safe', 'bbbbbbbb'],
      ['roll'],
      ['report', 8, 'Pump 2 is off'],
    ]);
  });

  it('refuses bad input and what only a person can say', async () => {
    const own = say(HUB, 5, { kind: 'trip', id: 'dddddddd', backAt: NOW, place: '', people: 1 });
    const { src, calls } = make([own], MemberRole.ADMIN);
    for (const body of [
      {},
      { do: 'toString' },
      { do: 'danger', what: 'x', level: 'huge' },
      { do: 'safe', id: 'bbbbbbbb' },
      { do: 'back', id: { a: 1 } },
      { do: 'back', id: 'dddddddd' },
      { do: 'report', hours: 100000 },
      { do: 'checkIn', state: 'help' },
    ]) {
      expect((await consoleFieldAction(src, 'laptop', body)).ok).toBe(false);
    }
    expect(await consoleFieldAction(src, 'phone', { do: 'checkIn', state: 'ok' })).toEqual({
      ok: false,
      error: 'Check in on the phone.',
    });
    expect(calls).toEqual([]);
    expect(await consoleFieldAction(src, 'laptop', { do: 'checkIn', state: 'off' })).toEqual({
      ok: true,
    });
  });
});
