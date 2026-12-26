import { base64UrlEncode, utf8ToBytes } from '../../crypto/primitives';
import { ENTRY_MAX_PAYLOAD } from '../../log';
import {
  FIELD_IDS,
  JOB_WHAT_MAX,
  SUPPLY_LIMITS,
  SUPPLY_WORDS,
  TRIP_PLACE_MAX,
  deriveFieldStatus,
  encodeFieldText,
  fieldDisplayText,
  moreJobText,
  parseFieldText,
  shiftReport,
  type FieldMember,
  type FieldMessageLike,
  type SupplyLevel,
} from '../index';

const M = (id: string, name: string, isSelf = false): FieldMember => ({
  peerIdHex: id.repeat(32),
  name,
  leads: false,
  isSelf,
});
const RAVI = M('bb', 'Ravi', true);
const KUMAR = M('cc', 'Kumar');
const TEAM = [RAVI, KUMAR];
const A = '0000000a';
const B = '0000000b';

let seq = 0;
const msg = (from: FieldMember, claimedAt: number, text: string): FieldMessageLike => ({
  authorPeerId: from.peerIdHex,
  authorName: from.name,
  seq: (seq += 1),
  claimedAt,
  text,
});
const stock = (
  id: string,
  level: SupplyLevel | 'gone',
  o: { what?: string; place?: string; amount?: string; after?: number } = {}
) =>
  encodeFieldText({
    kind: 'stock',
    id,
    level,
    what: o.what ?? 'Water',
    place: o.place ?? 'Base',
    amount: o.amount ?? '20 l',
    after: o.after ?? 0,
  });
const board = (messages: FieldMessageLike[]) => deriveFieldStatus(messages, TEAM, 1000).supplies;

describe('supply messages (ADR-074)', () => {
  it('round-trips and shows a readable text', () => {
    const text = stock(A, 'low', { what: 'தண்ணீர்\nwater', place: 'Shaft: 2', after: 77 });
    expect(parseFieldText(text)).toEqual({
      kind: 'stock',
      id: A,
      level: 'low',
      what: 'தண்ணீர் water',
      place: 'Shaft: 2',
      amount: '20 l',
      after: 77,
    });
    expect(fieldDisplayText(text)).toBe('📦 Running low: தண்ணீர் water · Shaft: 2 · 20 l');
    expect(fieldDisplayText(stock(A, 'out', { place: '' }))).toBe('📦 Nothing left: Water');
  });

  it('fits the longest Tamil texts, also in the job that asks for more', () => {
    const what = 'நீ'.repeat(SUPPLY_LIMITS.what);
    const text = stock(A, 'ok', {
      what,
      place: 'நீ'.repeat(TRIP_PLACE_MAX),
      amount: 'நீ'.repeat(SUPPLY_LIMITS.amount),
    });
    expect(utf8ToBytes(text).length).toBeLessThan(ENTRY_MAX_PAYLOAD);
    expect(moreJobText({ what: 'x'.repeat(SUPPLY_LIMITS.what) }).length).toBeLessThanOrEqual(
      JOB_WHAT_MAX
    );
  });

  it('refuses broken markers', () => {
    const raw = (id: string, level: string, data: unknown) =>
      `x\n\u2063WTFLD1:stock:${id}:${level}:${base64UrlEncode(utf8ToBytes(JSON.stringify(data)))}`;
    expect(parseFieldText(raw(A, 'ok', ['Water', '', '', 0]))).not.toBeNull();
    for (const text of [
      raw('zz', 'ok', ['Water', '', '', 0]),
      raw(A, 'plenty', ['Water', '', '', 0]),
      raw(A, 'ok', ['', '', '', 0]),
      raw(A, 'ok', ['Water', 3, '', 0]),
      raw(A, 'ok', ['Water', '', '']),
      raw(A, 'ok', ['Water', '', '', '5']),
      raw(A, 'ok', ['Water', '', '', -5]),
      raw(A, 'ok', ['Water', '', '', 1.5]),
    ])
      expect(parseFieldText(text)).toBeNull();
    expect(() => stock(A, 'ok', { what: ' ' })).toThrow(RangeError);
  });

  it('has usual words for every field that fit', () => {
    for (const id of FIELD_IDS) {
      expect(SUPPLY_WORDS[id].length).toBeGreaterThan(3);
      for (const w of SUPPLY_WORDS[id]) expect(w.length).toBeLessThanOrEqual(SUPPLY_LIMITS.what);
    }
  });
});

describe('supplies board (ADR-074)', () => {
  it('shows the newest word of anyone, empty ones first', () => {
    const list = board([
      msg(RAVI, 10, stock(A, 'ok')),
      msg(RAVI, 11, stock(B, 'ok', { what: 'Fuel' })),
      msg(KUMAR, 50, stock(A, 'low', { amount: '2 l' })),
      msg(RAVI, 60, stock(B, 'out', { what: 'Fuel' })),
    ]);
    expect(list).toMatchObject([
      { id: B, what: 'Fuel', level: 'out', amount: '', name: 'Ravi', isSelf: true, at: 60 },
      { id: A, what: 'Water', level: 'low', amount: '2 l', name: 'Kumar', isSelf: false, at: 50 },
    ]);
  });

  it('comes to the same board in any order of arrival', () => {
    const all = [
      msg(RAVI, 10, stock(A, 'ok')),
      msg(RAVI, 50, stock(A, 'low')),
      msg(KUMAR, 50, stock(A, 'out')),
    ];
    const first = board(all);
    expect(board([...all].reverse())).toEqual(first);
    expect(first[0].name).toBe('Kumar');
  });

  it('takes the newer word although a clock was ahead', () => {
    const wrong = msg(KUMAR, 900_000, stock(A, 'ok'));
    const [seen] = board([wrong]);
    const next = msg(RAVI, 100, stock(A, 'out', { after: seen.order }));
    expect(board([next, wrong])).toMatchObject([{ level: 'out', at: 100, name: 'Ravi' }]);
  });

  it('takes an item off, and an older word does not bring it back', () => {
    const old = msg(KUMAR, 20, stock(A, 'low'));
    const gone = msg(RAVI, 30, stock(A, 'gone'));
    expect(board([old, gone])).toEqual([]);
    expect(board([gone, old])).toEqual([]);
    expect(board([old, gone, msg(KUMAR, 40, stock(A, 'ok'))])).toHaveLength(1);
  });

  it('is in the shift report when it runs low', () => {
    const messages = [
      msg(RAVI, 100, stock(A, 'low')),
      msg(RAVI, 101, stock(B, 'ok', { what: 'Fuel' })),
    ];
    const report = shiftReport({
      messages,
      members: TEAM,
      status: deriveFieldStatus(messages, TEAM, 1000),
      fromSec: 0,
      nowSec: 1000,
      note: '',
      cut: false,
    });
    expect(report).toContain('Supplies that run low: 1 of 2\n- Water · Base: low, 20 l (Ravi, ');
    expect(report).not.toContain('Fuel');
  });
});
