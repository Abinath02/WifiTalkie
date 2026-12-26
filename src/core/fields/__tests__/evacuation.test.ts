import { base64UrlEncode, utf8ToBytes } from '../../crypto/primitives';
import {
  ROLL_MAX_AGE_SEC,
  canEndEvacuation,
  deriveFieldStatus,
  deriveHeadcount,
  encodeFieldText,
  evacuationAlarm,
  evacuationText,
  fieldDisplayText,
  parseFieldText,
  shiftReport,
  unansweredEvacuation,
  type CheckInState,
  type FieldMember,
  type FieldMessageLike,
} from '../index';

const M = (id: string, name: string, leads: boolean, isSelf = false): FieldMember => ({
  peerIdHex: id.repeat(32),
  name,
  leads,
  isSelf,
});
const BOSS = M('aa', 'Boss', true);
const RAVI = M('bb', 'Ravi', false);
const KUMAR = M('cc', 'Kumar', false);
const GONE = M('dd', 'Gone', false);
const as = (self: FieldMember) =>
  [BOSS, RAVI, KUMAR].map((m) => ({ ...m, isSelf: m.peerIdHex === self.peerIdHex }));
const A = '0000000a';
const B = '0000000b';
const T = 100_000;

let seq = 0;
const msg = (from: FieldMember, claimedAt: number, text: string): FieldMessageLike => ({
  authorPeerId: from.peerIdHex,
  authorName: from.name,
  seq: (seq += 1),
  claimedAt,
  text,
});
const out = (id: string, why = 'Gas', meet = 'Gate 1') =>
  encodeFieldText({ kind: 'out', id, why, meet });
const end = (id: string) => encodeFieldText({ kind: 'outEnd', id });
const say = (state: CheckInState, rollId: string | null) =>
  encodeFieldText({ kind: 'checkIn', state, rollId });
const read = (messages: FieldMessageLike[], self = KUMAR, now = T + 60) =>
  deriveFieldStatus(messages, as(self), now);

describe('evacuation messages (ADR-071)', () => {
  it('round-trip and show a readable text', () => {
    expect(fieldDisplayText(out(A))).toBe('🚨 EVERYBODY OUT: Gas\nGo to: Gate 1');
    expect(fieldDisplayText(out(A, ' ', ''))).toBe('🚨 EVERYBODY OUT NOW');
    expect(parseFieldText(out(A))).toEqual({ kind: 'out', id: A, why: 'Gas', meet: 'Gate 1' });
    expect(parseFieldText(end(A))).toEqual({ kind: 'outEnd', id: A });
    expect(fieldDisplayText(end(A))).toMatch(/only when your leader says so/);
  });

  it('refuse broken ones', () => {
    const data = (v: unknown) => base64UrlEncode(utf8ToBytes(JSON.stringify(v)));
    for (const m of [
      `out:${A}`,
      `out:zz:${data(['', ''])}`,
      `out:${A}:${data([''])}`,
      `out:${A}:${data([1, ''])}`,
      `out:${A}:%%`,
      'outEnd:zz',
      `outEnd:${A}:x`,
    ])
      expect(parseFieldText(`x\n\u2063WTFLD1:${m}`)).toBeNull();
    expect(() => out('zz')).toThrow(RangeError);
    expect(() => end('zz')).toThrow(RangeError);
  });
});

describe('a running evacuation', () => {
  it('can be called by anyone in the team, not by someone who left', () => {
    expect(read([msg(GONE, T, out(A))]).roll).toBeNull();
    const { roll } = read([msg(RAVI, T, out(A))]);
    expect(roll).toMatchObject({ id: A, startedBy: 'Ravi', out: { why: 'Gas', meet: 'Gate 1' } });
    // Ravi may still be inside.
    expect(roll?.answers.size).toBe(0);
    expect(evacuationText(roll!)).toBe('Gas · go to Gate 1');
    expect(read([msg(RAVI, T, out(A))], KUMAR, T + ROLL_MAX_AGE_SEC + 1).roll).toBeNull();
  });

  it('is ended by the caller or a leader only', () => {
    const list = [msg(RAVI, T, out(A))];
    expect(read([...list, msg(KUMAR, T + 1, end(A))]).roll).not.toBeNull();
    expect(read([...list, msg(RAVI, T + 1, end(A))]).roll).toBeNull();
    expect(read([...list, msg(BOSS, T + 1, end(A))]).roll).toBeNull();
    const { roll } = read(list);
    expect(canEndEvacuation(roll!, as(KUMAR))).toBe(false);
    expect(canEndEvacuation(roll!, as(RAVI))).toBe(true);
    expect(canEndEvacuation(roll!, as(BOSS))).toBe(true);
  });

  it('goes before a roll call, whichever is newer', () => {
    const roll = (at: number) => msg(BOSS, at, encodeFieldText({ kind: 'roll', id: B }));
    expect(read([msg(RAVI, T, out(A)), roll(T + 5)]).roll?.id).toBe(A);
    expect(read([msg(RAVI, T, out(A)), roll(T - 5)]).roll?.id).toBe(A);
    // An answer to the roll call says nothing about being out.
    const s = read([msg(RAVI, T, out(A)), roll(T + 5), msg(KUMAR, T + 6, say('ok', B))]);
    expect(s.roll?.answers.size).toBe(0);
    expect(read([msg(RAVI, T, out(A)), roll(T + 5), msg(RAVI, T + 6, end(A))]).roll).toMatchObject({
      id: B,
      out: null,
    });
  });

  it('is one when two people press at the same time', () => {
    const list = [
      msg(KUMAR, T + 1, out(B, 'Smoke', 'Gate 2')),
      msg(RAVI, T, out(A, '', '')),
      msg(BOSS, T + 9, say('ok', B)),
    ];
    const { roll } = read(list);
    expect(roll).toMatchObject({ id: A, out: { why: 'Smoke', meet: 'Gate 2' } });
    expect(roll?.out?.calls.map((c) => c.id)).toEqual([A, B]);
    expect(roll?.answers.size).toBe(1);
    expect(read([...list, msg(RAVI, T + 10, end(A))]).roll?.id).toBe(B);
  });

  it('sounds until this person answers, but not for the caller', () => {
    const list = [msg(RAVI, T, out(A))];
    expect(evacuationAlarm(read(list), as(KUMAR))).toEqual({
      title: 'EVERYBODY OUT: Gas',
      text: 'Go to: Gate 1. Then open WifiTalkie and tap "I\'m out". From Ravi.',
    });
    expect(evacuationAlarm(read(list, RAVI), as(RAVI))).toBeNull();
    expect(unansweredEvacuation(read(list, RAVI), as(RAVI))).not.toBeNull();
    for (const state of ['ok', 'help'] as const) {
      const s = read([...list, msg(KUMAR, T + 5, say(state, A))]);
      expect(evacuationAlarm(s, as(KUMAR))).toBeNull();
      expect(unansweredEvacuation(s, as(KUMAR))).toBeNull();
    }
    // An "I'm OK" from before the alarm is no answer.
    const before = read([msg(KUMAR, T - 5, say('ok', null)), ...list]);
    expect(evacuationAlarm(before, as(KUMAR))).not.toBeNull();
    expect(evacuationAlarm(read([]), as(KUMAR))).toBeNull();
  });

  it('says where the missing went, and who was off duty', () => {
    const s = read([
      msg(BOSS, T - 50, say('off', null)),
      msg(
        KUMAR,
        T - 40,
        encodeFieldText({ kind: 'trip', id: B, backAt: T + 5000, place: 'Shaft 2', people: 3 })
      ),
      msg(RAVI, T, out(A)),
      msg(RAVI, T + 5, say('ok', A)),
    ]);
    const h = deriveHeadcount(s, as(KUMAR), 60, T + 60);
    expect(h.rows).toMatchObject([
      { name: 'Kumar', state: 'missing', place: 'Shaft 2', people: 3 },
      { name: 'Boss', state: 'missing', wasOff: true },
      { name: 'Ravi', state: 'ok' },
    ]);
  });

  it('does not take the caller for somebody who went home', () => {
    const s = read([msg(RAVI, T - 50, say('off', null)), msg(RAVI, T, out(A))]);
    const row = deriveHeadcount(s, as(KUMAR), 60, T + 60).rows.find((r) => r.name === 'Ravi');
    expect(row).toMatchObject({ state: 'missing', wasOff: false });
  });

  it('is in the shift report', () => {
    const list = [msg(RAVI, T, out(A)), msg(GONE, T, out(B, 'Joke'))];
    const text = shiftReport({
      messages: list,
      members: as(KUMAR),
      status: read(list),
      fromSec: T - 60,
      nowSec: T + 60,
      note: '',
      cut: false,
    });
    expect(text).toContain('SOS, calls for help and evacuations: 1');
    expect(text).toContain('Ravi: 🚨 EVERYBODY OUT: Gas');
  });
});
