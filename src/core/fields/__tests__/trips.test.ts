import { utf8ToBytes } from '../../crypto/primitives';
import { ENTRY_MAX_PAYLOAD } from '../../log';
import {
  FIELD_IDS,
  REMINDERS_MAX,
  TRIP_GRACE_SEC,
  TRIP_KEEP_SEC,
  TRIP_MINUTES,
  TRIP_PLACE_MAX,
  TRIP_WORDS,
  deriveFieldStatus,
  deriveTrips,
  encodeFieldText,
  fieldDisplayText,
  formatClock,
  parseFieldText,
  tripBoard,
  tripReminders,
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
const trip = (id: string, backAt: number, place = 'North path', people = 1) =>
  encodeFieldText({ kind: 'trip', id, backAt, place, people });
const back = (id: string) => encodeFieldText({ kind: 'tripEnd', id, own: true });
const closed = (id: string) => encodeFieldText({ kind: 'tripEnd', id, own: false, who: 'Ravi' });
const A = '0000000a';
const B = '0000000b';

describe('trip messages (ADR-063)', () => {
  const at = Math.floor(new Date(2026, 11, 23, 14, 30).getTime() / 1000);

  it('round-trips and shows a readable text', () => {
    const text = encodeFieldText(
      { kind: 'trip', id: A, backAt: at, place: 'வடக்கு\npath', people: 3 },
      at - 3600
    );
    expect(parseFieldText(text)).toEqual({
      kind: 'trip',
      id: A,
      backAt: at,
      place: 'வடக்கு path',
      people: 3,
    });
    expect(fieldDisplayText(text)).toBe('🚶 Going to: வடக்கு path · 3 people · back by 14:30');
    expect(fieldDisplayText(trip(A, at, ''))).toBe('🚶 Going out · back by 14:30');
    expect(formatClock(at, at - 86_400)).toBe('14:30 on 2026-12-23');
    expect(parseFieldText(back(A))).toEqual({ kind: 'tripEnd', id: A, own: true });
    expect(parseFieldText(closed(A))).toEqual({ kind: 'tripEnd', id: A, own: false });
    expect(fieldDisplayText(closed(A))).toBe('✅ Ravi is back');
  });

  it('bounds place and people, and ignores broken markers', () => {
    const long = trip(A, at, 'அ'.repeat(500), 1e9);
    expect(parseFieldText(long)).toMatchObject({ place: 'அ'.repeat(TRIP_PLACE_MAX), people: 99 });
    expect(utf8ToBytes(long).byteLength).toBeLessThan(ENTRY_MAX_PAYLOAD);
    const good = trip(A, at);
    const data = good.slice(good.lastIndexOf(':') + 1);
    for (const bad of [
      `trip:${A}:${at}`,
      `trip:${A}:0:${data}`,
      `trip:${A}:-5:${data}`,
      `trip:${A}:99999999999:${data}`,
      `trip:${A}:${at}:!!`,
      `trip:${A}:${at}:bnVsbA`,
      `trip:zz:${at}:${data}`,
      'back:zz',
      `back:${A}:x`,
    ]) {
      expect(parseFieldText(`x\n\u2063WTFLD1:${bad}`)).toBeNull();
    }
    expect(() => trip('nope', at)).toThrow(RangeError);
    expect(() => trip(A, 1.5)).toThrow(RangeError);
  });

  it('has words and a usual time for every field', () => {
    for (const id of FIELD_IDS) expect(TRIP_MINUTES).toContain(TRIP_WORDS[id].minutes);
  });
});

describe('in/out board', () => {
  it('shows who is out, late ones first, and counts people without a phone', () => {
    const log = [
      msg(KUMAR, 100, trip(A, 5000, 'Level 3', 4)),
      msg(RAVI, 200, trip(B, 1000, 'Level 1')),
    ];
    const trips = deriveTrips(log, TEAM, 1001);
    expect(trips.map((t) => [t.name, t.isSelf, t.people])).toEqual([
      ['Ravi', true, 1],
      ['Kumar', false, 4],
    ]);
    expect(tripBoard(trips, 1000)).toMatchObject({ people: 5, late: 0 });
    expect(tripBoard(trips, 1001)).toMatchObject({ people: 5, late: 1 });
  });

  it('a new time keeps the start, also when the messages come in another order', () => {
    const first = msg(RAVI, 100, trip(A, 1000));
    const more = msg(RAVI, 900, trip(A, 3000));
    for (const log of [
      [first, more],
      [more, first],
    ]) {
      expect(deriveTrips(log, TEAM, 1500)).toMatchObject([{ startedAt: 100, backAt: 3000 }]);
    }
  });

  it('goes by the number of the entry, not by a wrong clock', () => {
    const wrong = msg(RAVI, 9999, trip(A, 99_999));
    const right = msg(RAVI, 200, trip(B, 1000));
    expect(deriveTrips([wrong, right], TEAM, 300).map((t) => t.id)).toEqual([B]);
  });

  it('only the person or a leader ends a trip', () => {
    const start = msg(RAVI, 100, trip(A, 1000));
    const ids = (end: FieldMessageLike) => deriveTrips([end, start], TEAM, 300).map((t) => t.id);
    expect(ids(msg(KUMAR, 200, back(A)))).toEqual([A]);
    expect(ids(msg(KUMAR, 200, closed(A)))).toEqual([A]);
    expect(ids(msg(RAVI, 200, back(B)))).toEqual([A]);
    expect(ids(msg(RAVI, 200, back(A)))).toEqual([]);
    expect(ids(msg(BOSS, 200, closed(A)))).toEqual([]);
  });

  it('an older trip does not come back when the newest one ends', () => {
    const log = [
      msg(RAVI, 100, trip(A, 1000)),
      msg(RAVI, 200, trip(B, 2000)),
      msg(RAVI, 300, back(B)),
    ];
    expect(deriveTrips(log, TEAM, 400)).toEqual([]);
  });

  it('keeps a late trip for a week, and one of a person who is not in the list', () => {
    const log = [msg(M('dd', 'Gone', false), 100, trip(A, 1000))];
    expect(deriveTrips(log, TEAM, 1000 + TRIP_KEEP_SEC)).toMatchObject([
      { name: 'Gone', isSelf: false },
    ]);
    expect(deriveTrips(log, TEAM, 1001 + TRIP_KEEP_SEC)).toEqual([]);
  });

  it('coming back is a check-in for the person, not when a leader says it', () => {
    const start = msg(RAVI, 100, trip(A, 1000));
    const self = deriveFieldStatus([start, msg(RAVI, 200, back(A))], TEAM, 300);
    expect(self.lastCheckIn.get('bb')).toEqual({ state: 'ok', at: 200 });
    const byBoss = deriveFieldStatus([start, msg(BOSS, 200, closed(A))], TEAM, 300);
    expect(byBoss.lastCheckIn.size).toBe(0);
    expect(byBoss.trips).toEqual([]);
  });
});

describe('reminders', () => {
  const trips = deriveTrips(
    [msg(KUMAR, 100, trip(A, 5000, 'Level 3', 4)), msg(RAVI, 200, trip(B, 1000, ''))],
    TEAM,
    300
  );

  it('asks the person at the time, and tells leaders later', () => {
    expect(tripReminders(trips, false).map((r) => [r.title, r.atMs])).toEqual([
      ['Are you back?', 1_000_000],
    ]);
    const leader = tripReminders(trips, true);
    expect(leader.map((r) => r.title)).toEqual(['Are you back?', 'Kumar is late']);
    expect(leader[1].atMs).toBe((5000 + TRIP_GRACE_SEC) * 1000);
    expect(leader[1].text).toContain('from Level 3');
    expect(leader[1].text).toContain('4 people');
  });

  it('gets a new id with a new time, and stays bounded', () => {
    const id = (backAt: number) =>
      tripReminders(deriveTrips([msg(RAVI, 1, trip(A, backAt))], TEAM, 2), false)[0].id;
    expect(id(100)).not.toBe(id(200));
    const many = Array.from({ length: 50 }, (_, i) => ({ ...trips[1], id: `x${i}` }));
    expect(tripReminders(many, true)).toHaveLength(REMINDERS_MAX);
  });
});
