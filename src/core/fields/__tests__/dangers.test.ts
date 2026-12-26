import { utf8ToBytes } from '../../crypto/primitives';
import { ENTRY_MAX_PAYLOAD } from '../../log';
import { encodeSosText } from '../../sos';
import {
  DANGER_WHAT_MAX,
  DANGER_WORDS,
  FIELD_IDS,
  TRIP_PLACE_MAX,
  dangersAt,
  deriveFieldStatus,
  encodeFieldText,
  fieldDisplayText,
  parseFieldText,
  samePlace,
  shiftReport,
  tripsAt,
  type DangerLevel,
  type FieldMember,
  type FieldMessageLike,
} from '../index';

const M = (id: string, name: string, leads: boolean, isSelf = false): FieldMember => ({
  peerIdHex: id,
  name,
  leads,
  isSelf,
});
const BOSS = M('aa', 'Boss', true);
const RAVI = M('bb', 'Ravi', false, true);
const KUMAR = M('cc', 'Kumar', false);
const TEAM = [BOSS, RAVI, KUMAR];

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
const danger = (id: string, what = 'Gas', place = 'Shaft 2', level: DangerLevel = 'care') =>
  encodeFieldText({ kind: 'danger', id, what, place, level });
const over = (id: string, text?: string) => encodeFieldText({ kind: 'dangerEnd', id, text });
const open = (messages: FieldMessageLike[], members = TEAM) =>
  deriveFieldStatus(messages, members, 1000).dangers;

describe('danger messages (ADR-065)', () => {
  it('round-trips and shows a readable text', () => {
    const text = danger(A, 'வாயு\nsmell', 'Shaft: 2', 'stop');
    expect(parseFieldText(text)).toEqual({
      kind: 'danger',
      id: A,
      what: 'வாயு smell',
      place: 'Shaft: 2',
      level: 'stop',
    });
    expect(fieldDisplayText(text)).toBe('⛔ Danger, keep out: வாயு smell · Shaft: 2');
    expect(fieldDisplayText(danger(A, 'Gas', ''))).toBe('⚠️ Danger: Gas · whole site');
    expect(parseFieldText(over(A))).toEqual({ kind: 'dangerEnd', id: A });
    expect(fieldDisplayText(over(A, 'Gas · Shaft 2'))).toBe('✅ Danger is over: Gas · Shaft 2');
    expect(fieldDisplayText(over(A))).toBe('✅ Danger is over');
  });

  it('fits into one entry with the longest texts', () => {
    const long = danger(A, '😀'.repeat(DANGER_WHAT_MAX + 9), '😀'.repeat(TRIP_PLACE_MAX + 9));
    expect(utf8ToBytes(long).length).toBeLessThan(ENTRY_MAX_PAYLOAD);
    expect(parseFieldText(long)).toMatchObject({ what: '😀'.repeat(DANGER_WHAT_MAX) });
  });

  it('refuses broken ones', () => {
    expect(() => danger(A, ' \n ')).toThrow(RangeError);
    expect(() => danger('xyz')).toThrow(RangeError);
    expect(() => over('xyz')).toThrow(RangeError);
    const good = danger(A);
    for (const bad of [
      good.replace(':care:', ':maybe:'),
      good.replace(A, 'zz'),
      `${good}:x`,
      `${good.slice(0, good.lastIndexOf(':'))}:WyIiLCJ4Il0`, // ["","x"]
      `${good.slice(0, good.lastIndexOf(':'))}:WzEsMl0`, // [1,2]
      over(A).replace(A, '1'),
    ]) {
      expect(parseFieldText(bad)).toBeNull();
    }
  });

  it('has words that can be sent for every field', () => {
    for (const id of FIELD_IDS) {
      const list = DANGER_WORDS[id];
      expect(new Set(list).size).toBe(list.length);
      expect(list.length).toBeGreaterThan(3);
      for (const w of list) expect(parseFieldText(danger(A, w))).toMatchObject({ what: w });
    }
  });
});

describe('danger board', () => {
  it('shows "keep out" first, then the newest', () => {
    const list = open([
      msg(RAVI, 10, danger(A, 'Old')),
      msg(KUMAR, 20, danger(B, 'New')),
      msg(BOSS, 5, danger(C, 'Stop', '', 'stop')),
    ]);
    expect(list.map((d) => d.what)).toEqual(['Stop', 'New', 'Old']);
    expect(list[2]).toMatchObject({ name: 'Ravi', isSelf: true, at: 10, fixed: null });
  });

  it('is closed by the reporter or a leader, not by others', () => {
    const report = msg(RAVI, 10, danger(A));
    expect(open([report, msg(KUMAR, 11, over(A))])).toHaveLength(1);
    expect(open([report, msg(RAVI, 11, over(A))])).toEqual([]);
    expect(open([report, msg(BOSS, 11, over(A))])).toEqual([]);
    // A leader keeps people out: a member cannot open the place again.
    expect(open([msg(BOSS, 10, danger(B)), msg(RAVI, 11, over(B))])).toHaveLength(1);
  });

  it('does not depend on the order of the messages or on the clock of the leader', () => {
    expect(open([msg(BOSS, 3, over(A)), msg(RAVI, 10, danger(A))])).toEqual([]);
  });

  it('lets nobody replace the report of someone else', () => {
    const list = open([
      msg(BOSS, 10, danger(A, 'Gas', 'Shaft 2', 'stop')),
      msg(KUMAR, 11, danger(A, 'Nothing', 'Shaft 2')),
    ]);
    expect(list.map((d) => [d.name, d.what])).toEqual([
      ['Boss', 'Gas'],
      ['Kumar', 'Nothing'],
    ]);
  });

  it('is no check-in and no roll call answer', () => {
    const s = deriveFieldStatus([msg(RAVI, 10, danger(A)), msg(RAVI, 11, over(A))], TEAM, 1000);
    expect(s.lastCheckIn.size).toBe(0);
    expect(s.site).toBeNull();
  });
});

describe('places', () => {
  it('compares whole words', () => {
    expect(samePlace('Level 3', 'level 3, north')).toBe(true);
    expect(samePlace('SHAFT-2', 'shaft 2')).toBe(true);
    expect(samePlace('மேற்கு வாயில்', 'மேற்கு வாயில்')).toBe(true);
    expect(samePlace('Level 3', 'Level 30')).toBe(false);
    expect(samePlace('Gate', 'Investigate')).toBe(false);
    expect(samePlace('', 'Level 3')).toBe(false);
    expect(samePlace(' - ', 'Level 3')).toBe(false);
  });

  it('finds the dangers for a trip and the people at a danger', () => {
    const s = deriveFieldStatus(
      [
        msg(BOSS, 10, danger(A, 'Gas', 'Shaft 2', 'stop')),
        msg(BOSS, 11, danger(B, 'Storm', '')),
        msg(BOSS, 12, danger(C, 'Ice', 'Gate')),
        msg(
          RAVI,
          13,
          encodeFieldText({ kind: 'trip', id: A, place: 'Shaft 2 east', people: 2, backAt: 5000 })
        ),
        msg(
          KUMAR,
          14,
          encodeFieldText({ kind: 'trip', id: B, place: '', people: 1, backAt: 5000 })
        ),
      ],
      TEAM,
      1000
    );
    expect(dangersAt(s.dangers, 'shaft 2').map((d) => d.what)).toEqual(['Gas', 'Storm']);
    expect(dangersAt(s.dangers, '').map((d) => d.what)).toEqual(['Storm']);
    const [gas, , storm] = s.dangers;
    expect(tripsAt(s.trips, gas).map((t) => t.name)).toEqual(['Ravi']);
    expect(storm.what).toBe('Storm');
    expect(tripsAt(s.trips, storm)).toEqual([]);
  });
});

describe('shift report', () => {
  const T0 = Math.floor(new Date(2026, 11, 24, 6, 0).getTime() / 1000);
  const NOW = T0 + 12 * 3600;
  const make = (messages: FieldMessageLike[], note = '', cut = false) =>
    shiftReport({
      messages,
      members: TEAM,
      status: deriveFieldStatus(messages, TEAM, NOW),
      fromSec: T0,
      nowSec: NOW,
      note,
      cut,
    });

  it('tells the next shift what is open and what happened', () => {
    const text = make(
      [
        msg(RAVI, T0 - 7200, danger(A, 'Loose rock', 'Level 3')),
        msg(BOSS, T0 + 3600, over(A, 'Loose rock · Level 3')),
        msg(BOSS, T0 + 60, danger(B, 'Gas', 'Shaft 2', 'stop')),
        msg(BOSS, T0 + 90, over(C, 'Old hole · Gate')),
        msg(KUMAR, T0 + 95, over('0000000d', 'Not mine · Gate')),
        msg(RAVI, T0 + 7200, encodeSosText({ kind: 'sos', reason: 'fall' })),
        msg(RAVI, T0 - 60, encodeSosText({ kind: 'sos', reason: 'manual' })),
        msg(KUMAR, T0 + 7300, encodeFieldText({ kind: 'checkIn', state: 'help', rollId: null })),
        msg(BOSS, T0 + 7400, encodeFieldText({ kind: 'roll', id: A })),
        msg(
          RAVI,
          T0 + 7500,
          encodeFieldText({ kind: 'trip', id: A, place: 'Shaft 2', people: 3, backAt: NOW - 60 })
        ),
      ],
      ' Pump 4 is off.\nCall the office. '
    );
    expect(text).toContain('06:00 to 18:00, made 18:00 on 2026-12-24');
    expect(text).toContain('Open dangers: 1\n- KEEP OUT: Gas · Shaft 2 (Boss, 06:01)');
    expect(text).toContain('Dangers that are over: 2\n- Loose rock · Level 3 (Boss, 07:00)\n- ✅');
    expect(text).toContain('Old hole · Gate (Boss, 06:01)');
    expect(text).not.toContain('Not mine');
    expect(text).toContain('Still out: 3 people\n- Ravi · Shaft 2, 3 people, back by 17:59 (LATE)');
    expect(text).toContain('- Need help: Kumar (08:01)');
    expect(text).toContain('- Never checked in: Ravi');
    expect(text).toContain(
      'SOS, calls for help and evacuations: 2\n- 08:00 Ravi: 🆘 SOS: Fall detected\n'
    );
    expect(text).toContain('Trips: 1. Roll calls: 1.');
    expect(text).toContain('Notes for the next shift\nPump 4 is off.\nCall the office.');
    expect(text).not.toContain('\u2063');
    expect(text).not.toContain('too many messages');
  });

  it('keeps "late" and "never checked in" apart', () => {
    const site = {
      field: null,
      emergencyPhone: '',
      meetingPoint: '',
      medical: '',
      notes: '',
      checkInMin: 30,
    };
    const text = make([
      msg(BOSS, T0, encodeFieldText({ kind: 'site', site })),
      msg(RAVI, T0 + 60, encodeFieldText({ kind: 'checkIn', state: 'ok', rollId: null })),
    ]);
    expect(text).toContain('- Late: Ravi (06:01)\n- Never checked in: Boss, Kumar\n');
  });

  it('says so when nothing happened, and when messages are missing', () => {
    const text = make([], '', true);
    expect(text).toContain(
      'Open dangers: 0\n\nDangers that are over: 0\n\nOpen jobs: 0\n\nJobs done: 0\n\nStill out: 0 people'
    );
    expect(text).not.toContain('Notes for');
    expect(text).toContain('There were too many messages');
  });

  it('keeps a danger that only the board still knows', () => {
    const status = deriveFieldStatus([msg(BOSS, 5, danger(A))], TEAM, NOW);
    const text = shiftReport({
      messages: [],
      members: TEAM,
      status,
      fromSec: T0,
      nowSec: NOW,
      note: '',
      cut: false,
    });
    expect(text).toContain('Open dangers: 1\n- Gas · Shaft 2 (Boss, ');
  });
});
