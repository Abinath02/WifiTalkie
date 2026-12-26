import { base64UrlEncode, utf8ToBytes } from '../../crypto/primitives';
import { ENTRY_MAX_PAYLOAD } from '../../log';
import {
  FIELD_IDS,
  JOB_WHAT_MAX,
  JOB_WORDS,
  TRIP_PLACE_MAX,
  deriveFieldStatus,
  deriveJobs,
  encodeFieldText,
  fieldDisplayText,
  jobForSelf,
  parseFieldText,
  shiftReport,
  type FieldMember,
  type FieldMessageLike,
  type JobMove,
} from '../index';

const M = (id: string, name: string, leads: boolean, isSelf = false): FieldMember => ({
  peerIdHex: id.repeat(32),
  name,
  leads,
  isSelf,
});
const BOSS = M('aa', 'Boss', true);
const RAVI = M('bb', 'Ravi', false, true);
const KUMAR = M('cc', 'Kumar', false);
const MALA = M('dd', 'Mala', false);
const TEAM = [BOSS, RAVI, KUMAR, MALA];

let seq = 0;
const msg = (from: FieldMember, claimedAt: number, text: string): FieldMessageLike => ({
  authorPeerId: from.peerIdHex,
  authorName: from.name,
  seq: (seq += 1),
  claimedAt,
  text,
});
const A = '0000000a';
const B = '0000000b';
const C = '0000000c';
const job = (
  id: string,
  o: { what?: string; place?: string; urgent?: boolean; for?: FieldMember } = {}
) =>
  encodeFieldText({
    kind: 'job',
    id,
    what: o.what ?? 'Bring water',
    place: o.place ?? 'Shaft 2',
    urgent: o.urgent ?? false,
    forPeer: o.for?.peerIdHex ?? null,
    forName: o.for?.name,
  });
const move = (id: string, m: JobMove, text?: string) =>
  encodeFieldText({ kind: 'jobMove', id, move: m, text });
const open = (messages: FieldMessageLike[], members = TEAM) =>
  deriveFieldStatus(messages, members, 1000).jobs;
const names = (list: readonly { name: string }[]) => list.map((p) => p.name);

describe('job messages (ADR-067)', () => {
  it('round-trips and shows a readable text', () => {
    const text = job(A, { what: 'தண்ணீர்\nwater', place: 'Shaft: 2', urgent: true, for: KUMAR });
    expect(parseFieldText(text)).toEqual({
      kind: 'job',
      id: A,
      what: 'தண்ணீர் water',
      place: 'Shaft: 2',
      urgent: true,
      forPeer: KUMAR.peerIdHex,
    });
    expect(fieldDisplayText(text)).toBe('❗ Job, now: தண்ணீர் water · Shaft: 2 · for Kumar');
    expect(fieldDisplayText(job(A, { place: '' }))).toBe('🛠️ Job: Bring water');
    for (const m of ['take', 'drop', 'done', 'cancel'] as const)
      expect(parseFieldText(move(A, m, 'x'))).toEqual({ kind: 'jobMove', id: A, move: m });
    expect(fieldDisplayText(move(A, 'done', 'Bring water'))).toBe('✅ Job done: Bring water');
    expect(fieldDisplayText(move(A, 'take'))).toBe('🙋 I do it');
  });

  it('fits into one entry with the longest texts', () => {
    const long = encodeFieldText({
      kind: 'job',
      id: A,
      what: '😀'.repeat(JOB_WHAT_MAX + 9),
      place: '😀'.repeat(TRIP_PLACE_MAX + 9),
      urgent: true,
      forPeer: KUMAR.peerIdHex,
      forName: '😀'.repeat(200),
    });
    expect(utf8ToBytes(long).length).toBeLessThan(ENTRY_MAX_PAYLOAD);
    expect(parseFieldText(long)).toMatchObject({ what: '😀'.repeat(JOB_WHAT_MAX) });
  });

  it('refuses broken ones', () => {
    expect(() => job(A, { what: ' \n ' })).toThrow(RangeError);
    expect(() => job('xyz')).toThrow(RangeError);
    expect(() => move('xyz', 'take')).toThrow(RangeError);
    expect(() => job(A, { for: { ...KUMAR, peerIdHex: 'zz' } })).toThrow(RangeError);
    const good = job(A);
    const data = (v: unknown) =>
      `${good.slice(0, good.lastIndexOf(':'))}:${base64UrlEncode(utf8ToBytes(JSON.stringify(v)))}`;
    expect(parseFieldText(data(['x', '', '']))).toMatchObject({ what: 'x', forPeer: null });
    for (const bad of [
      good.replace(':later:', ':soon:'),
      good.replace(A, 'zz'),
      `${good}:x`,
      data(['', 'x', '']),
      data([1, 'x', '']),
      data(['x', 'y']),
      data(['x', 'y', 'nobody']),
      move(A, 'take').replace(A, '1'),
      move(A, 'take').replace(':take:', ':steal:'),
    ]) {
      expect(parseFieldText(bad)).toBeNull();
    }
  });

  it('has words that can be sent for every field', () => {
    for (const id of FIELD_IDS) {
      const list = JOB_WORDS[id];
      expect(new Set(list).size).toBe(list.length);
      expect(list.length).toBeGreaterThan(3);
      for (const w of list) expect(parseFieldText(job(A, { what: w }))).toMatchObject({ what: w });
    }
  });
});

describe('job board', () => {
  it('shows urgent ones first, then free ones, then the oldest', () => {
    const list = open([
      msg(BOSS, 10, job(A, { what: 'taken' })),
      msg(BOSS, 30, job(B, { what: 'free, new' })),
      msg(BOSS, 20, job(C, { what: 'free, old' })),
      msg(KUMAR, 40, job('0000000d', { what: 'urgent', urgent: true })),
      msg(RAVI, 50, move(A, 'take')),
    ]);
    expect(list.map((j) => j.what)).toEqual(['urgent', 'free, old', 'free, new', 'taken']);
  });

  it('names everybody who is on it, and nobody who gave it back', () => {
    const list = [
      msg(BOSS, 10, job(A)),
      msg(KUMAR, 13, move(A, 'take')),
      msg(RAVI, 12, move(A, 'take')),
    ];
    expect(names(open(list)[0].doers)).toEqual(['Ravi', 'Kumar']);
    // The clock of Ravi's phone went back; the number of the entry counts.
    const back = [...list, msg(RAVI, 1, move(A, 'drop'))];
    expect(names(open(back)[0].doers)).toEqual(['Kumar']);
    expect(names(open([...back, msg(RAVI, 2, move(A, 'take'))])[0].doers)).toHaveLength(2);
    // Somebody who left the team is on nothing: the job is free again.
    expect(names(open(back, [BOSS, RAVI])[0].doers)).toEqual([]);
  });

  it('is done by the asker, a leader or whoever took it, not by others', () => {
    const ask = msg(KUMAR, 10, job(A));
    const took = msg(RAVI, 11, move(A, 'take'));
    expect(open([ask, msg(RAVI, 12, move(A, 'done'))])).toHaveLength(1);
    expect(open([ask, took, msg(MALA, 12, move(A, 'done'))])).toHaveLength(1);
    expect(open([ask, took, msg(RAVI, 12, move(A, 'done'))])).toEqual([]);
    expect(open([ask, msg(KUMAR, 12, move(A, 'done'))])).toEqual([]);
    expect(open([ask, msg(BOSS, 12, move(A, 'done'))])).toEqual([]);
    const chosen = msg(BOSS, 10, job(B, { for: MALA }));
    expect(open([chosen, msg(MALA, 12, move(B, 'done'))])).toEqual([]);
    // The order of the messages does not matter.
    expect(open([msg(RAVI, 12, move(A, 'done')), took, ask])).toEqual([]);
  });

  it('is called off only by the asker or a leader', () => {
    const ask = msg(KUMAR, 10, job(A));
    const took = msg(RAVI, 11, move(A, 'take'));
    expect(open([ask, took, msg(RAVI, 12, move(A, 'cancel'))])).toHaveLength(1);
    expect(open([ask, took, msg(KUMAR, 12, move(A, 'cancel'))])).toEqual([]);
    const all = deriveJobs([ask, took, msg(BOSS, 12, move(A, 'cancel'))], TEAM);
    expect(all[0].closed).toEqual({ by: 'Boss', at: 12, done: false });
  });

  it('lets only leaders choose a person, and only from the team', () => {
    expect(open([msg(BOSS, 1, job(A, { for: KUMAR }))])[0].forPerson?.name).toBe('Kumar');
    expect(open([msg(RAVI, 1, job(A, { for: KUMAR }))])[0].forPerson).toBeNull();
    expect(open([msg(BOSS, 1, job(A, { for: KUMAR }))], [BOSS, RAVI])[0].forPerson).toBeNull();
  });

  it('lets nobody replace the job of someone else', () => {
    const list = open([msg(BOSS, 10, job(A)), msg(KUMAR, 11, job(A, { what: 'Nothing' }))]);
    expect(list.map((j) => [j.name, j.what])).toEqual([
      ['Boss', 'Bring water'],
      ['Kumar', 'Nothing'],
    ]);
  });

  it('is no check-in and no roll call answer', () => {
    const s = deriveFieldStatus([msg(RAVI, 1, job(A)), msg(RAVI, 2, move(A, 'done'))], TEAM, 1000);
    expect(s.lastCheckIn.size).toBe(0);
    expect(s.site).toBeNull();
  });
});

describe('what the talk screen asks', () => {
  const forMe = (messages: FieldMessageLike[], who = RAVI) =>
    jobForSelf(open(messages), who.peerIdHex)?.what ?? null;

  it('asks the chosen person until they answer', () => {
    const ask = msg(BOSS, 10, job(A, { for: RAVI }));
    expect(forMe([ask])).toBe('Bring water');
    expect(forMe([ask], KUMAR)).toBeNull();
    expect(forMe([ask, msg(RAVI, 11, move(A, 'take'))])).toBeNull();
    expect(forMe([ask, msg(RAVI, 11, move(A, 'drop'))])).toBeNull();
    // Someone else already does it.
    expect(forMe([ask, msg(KUMAR, 11, move(A, 'take'))])).toBeNull();
    expect(jobForSelf(open([ask]), '')).toBeNull();
  });

  it('asks everybody when it is urgent and nobody does it, but not the asker', () => {
    const ask = msg(KUMAR, 10, job(A, { urgent: true }));
    expect(forMe([ask])).toBe('Bring water');
    expect(forMe([ask], KUMAR)).toBeNull();
    expect(forMe([ask, msg(MALA, 11, move(A, 'take'))])).toBeNull();
    expect(forMe([msg(KUMAR, 10, job(B))])).toBeNull();
  });

  it('asks the others when the chosen person cannot do an urgent one', () => {
    const ask = msg(BOSS, 10, job(A, { urgent: true, for: KUMAR }));
    expect(forMe([ask])).toBeNull();
    expect(forMe([ask, msg(KUMAR, 11, move(A, 'drop'))])).toBe('Bring water');
    expect(forMe([ask, msg(KUMAR, 11, move(A, 'drop'))], KUMAR)).toBeNull();
  });
});

describe('jobs in the shift report', () => {
  const T0 = Math.floor(new Date(2026, 11, 26, 6, 0).getTime() / 1000);
  const NOW = T0 + 12 * 3600;
  const make = (messages: FieldMessageLike[], status = deriveFieldStatus(messages, TEAM, NOW)) =>
    shiftReport({
      messages,
      members: TEAM,
      status,
      fromSec: T0,
      nowSec: NOW,
      note: '',
      cut: false,
    });

  it('lists open jobs with who is on it, and what was done in this time', () => {
    const D = '0000000d';
    const text = make([
      msg(BOSS, T0 + 60, job(A, { urgent: true })),
      msg(BOSS, T0 + 120, job(B, { what: 'Fix pump', place: '', for: KUMAR })),
      msg(KUMAR, T0 - 7200, job(C, { what: 'Clean up' })),
      msg(MALA, T0 + 180, move(C, 'take')),
      msg(BOSS, T0 - 7200, job(D, { what: 'Done today' })),
      msg(RAVI, T0 + 1800, move(D, 'take')),
      msg(BOSS, T0 + 3600, move(D, 'done')),
      msg(BOSS, T0 - 7200, job('0000000e', { what: 'Done before' })),
      msg(BOSS, T0 - 3600, move('0000000e', 'done')),
      msg(BOSS, T0 + 1, job('0000000f', { what: 'Called off' })),
      msg(BOSS, T0 + 2, move('0000000f', 'cancel')),
      msg(RAVI, T0 + 7200, move('000000aa', 'done', 'From last week')),
    ]);
    expect(text).toContain(
      [
        'Open jobs: 3',
        '- NOW: Bring water · Shaft 2 (Boss, 06:01; nobody yet)',
        '- Fix pump (Boss, 06:02; for Kumar, not started)',
      ].join('\n')
    );
    expect(text).toMatch(/- Clean up · Shaft 2 \(Kumar, 04:00[^;]*; on it: Mala\)/);
    expect(text).toContain(
      'Jobs done: 2\n- Done today · Shaft 2 (Ravi, closed by Boss, 07:00)\n- ✅ Job done: From last week (Ravi, 08:00)'
    );
    expect(text).not.toContain('Done before');
    expect(text).not.toContain('Called off');
  });

  it('keeps a job that only the board still knows', () => {
    const status = deriveFieldStatus([msg(BOSS, 5, job(A))], TEAM, NOW);
    expect(make([], status)).toContain('Open jobs: 1\n- Bring water · Shaft 2 (Boss, ');
  });
});
