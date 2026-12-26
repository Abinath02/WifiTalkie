import { base64UrlEncode, utf8ToBytes } from '../../crypto/primitives';
import { ENTRY_MAX_PAYLOAD } from '../../log';
import {
  FIRST_AID_CARDS,
  HURT_CHECK_SEC,
  HURT_LIMITS,
  TRIP_PLACE_MAX,
  aidForCasualty,
  casualtyNow,
  deriveCasualties,
  deriveFieldStatus,
  encodeFieldText,
  fieldDisplayText,
  handoverText,
  isCheckDue,
  isSerious,
  parseFieldText,
  shiftReport,
  type FieldMember,
  type FieldMessageLike,
  type HurtCheck,
  type HurtEnd,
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
const TEAM = [BOSS, RAVI, KUMAR];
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
const look = (o: Partial<HurtCheck> = {}): HurtCheck => ({
  awake: null,
  breathing: null,
  seen: '',
  did: '',
  ...o,
});
const hurt = (id: string, check: HurtCheck = look(), what = 'Fell') =>
  encodeFieldText({
    kind: 'hurt',
    id,
    at: 900,
    what,
    place: 'Block B',
    who: 'Man, about 40',
    injuries: 'Left leg',
    check,
  });
const again = (id: string, check: HurtCheck) => encodeFieldText({ kind: 'hurtCheck', id, check });
const end = (id: string, how: HurtEnd, text?: string) =>
  encodeFieldText({ kind: 'hurtEnd', id, how, text });
const MARK = '\u2063WTFLD1:';
const data = (v: unknown) => base64UrlEncode(utf8ToBytes(JSON.stringify(v)));

describe('casualty messages (ADR-070)', () => {
  it('round-trip and show a readable text', () => {
    const check = look({ awake: 'V', breathing: 'ok', seen: 'Pulse 90', did: 'Kept warm' });
    const text = hurt(A, check);
    expect(fieldDisplayText(text)).toBe(
      '🩹 Hurt: Fell · Block B\nMan, about 40\nInjuries: Left leg\n' +
        'Now: Reacts to voice only, breathing normally; Pulse 90\nDone: Kept warm'
    );
    expect(parseFieldText(text)).toEqual({
      kind: 'hurt',
      id: A,
      at: 900,
      what: 'Fell',
      place: 'Block B',
      who: 'Man, about 40',
      injuries: 'Left leg',
      check,
    });
    expect(parseFieldText(again(A, check))).toEqual({ kind: 'hurtCheck', id: A, check });
    expect(parseFieldText(end(A, 'handed'))).toEqual({ kind: 'hurtEnd', id: A, how: 'handed' });
    expect(fieldDisplayText(end(A, 'well', 'Fell · Block B'))).toBe(
      '✅ No more help needed: Fell · Block B'
    );
  });

  it('fit into one entry with the longest Tamil texts', () => {
    const t = (n: number) => 'அ'.repeat(n);
    const text = encodeFieldText({
      kind: 'hurt',
      id: A,
      at: 1_800_000_000,
      what: t(HURT_LIMITS.what),
      place: t(TRIP_PLACE_MAX),
      who: t(HURT_LIMITS.who),
      injuries: t(HURT_LIMITS.injuries),
      check: look({
        awake: 'P',
        breathing: 'bad',
        seen: t(HURT_LIMITS.seen),
        did: t(HURT_LIMITS.did),
      }),
    });
    expect(utf8ToBytes(text).length).toBeLessThan(ENTRY_MAX_PAYLOAD - 50);
  });

  it('refuse broken ones, and keep the rest of a value they do not know', () => {
    for (const m of [
      `hurt:${A}:900:${data(['Fell', '', '', '', '', '', ''])}`,
      `hurt:${A}:900:${data([' ', '', '', '', '', '', '', ''])}`,
      `hurt:${A}:900:${data(['Fell', 1, '', '', '', '', '', ''])}`,
      `hurt:${A}:0:${data(['Fell', '', '', '', '', '', '', ''])}`,
      `hurt:xx:900:${data(['Fell', '', '', '', '', '', '', ''])}`,
      `check:${A}:${data(['A', 'ok', 1, ''])}`,
      `check:${A}:%%`,
      `handed:${A}:x`,
      'well:zz',
    ])
      expect(parseFieldText(`x\n${MARK}${m}`)).toBeNull();
    expect(parseFieldText(`x\n${MARK}check:${A}:${data(['Z', 'ok', 'x\u0007', ''])}`)).toEqual({
      kind: 'hurtCheck',
      id: A,
      check: look({ breathing: 'ok', seen: 'x' }),
    });
    expect(() => again(A, look({ seen: '  ' }))).toThrow(RangeError);
    expect(() => hurt(A, look(), ' ')).toThrow(RangeError);
  });
});

describe('deriveCasualties', () => {
  it('collects the checks of everybody in the order of time', () => {
    const [c] = deriveCasualties(
      [
        msg(KUMAR, 1200, again(A, look({ awake: 'C' }))),
        msg(RAVI, 1000, hurt(A, look({ awake: 'A', breathing: 'ok' }))),
        msg(BOSS, 1100, again(A, look({ did: 'Bandage' }))),
      ],
      TEAM
    );
    expect(c.checks.map((k) => [k.by, k.at])).toEqual([
      ['Ravi', 1000],
      ['Boss', 1100],
      ['Kumar', 1200],
    ]);
    // The last check did not say how the person breathes: the one before still counts.
    expect(casualtyNow(c)).toEqual({ awake: 'C', breathing: 'ok', at: 1200 });
    expect(c).toMatchObject({ hurtAt: 900, isSelf: true, closed: null });
    expect(isCheckDue(c, 1200 + HURT_CHECK_SEC)).toBe(false);
    expect(isCheckDue(c, 1201 + HURT_CHECK_SEC)).toBe(true);
  });

  it('is closed by the writer, a leader or a helper, not by others', () => {
    const closed = (...m: FieldMessageLike[]) =>
      deriveCasualties([msg(RAVI, 1000, hurt(A)), ...m], TEAM)[0].closed;
    expect(closed(msg(KUMAR, 1100, end(A, 'well')))).toBeNull();
    expect(closed(msg(RAVI, 1100, end(A, 'handed')))).toEqual({
      by: 'Ravi',
      at: 1100,
      how: 'handed',
    });
    expect(closed(msg(BOSS, 1100, end(A, 'well')))).toMatchObject({ by: 'Boss' });
    expect(
      closed(msg(KUMAR, 1050, again(A, look({ awake: 'A' }))), msg(KUMAR, 1100, end(A, 'well')))
    ).toMatchObject({ by: 'Kumar', how: 'well' });
    expect(closed(msg(RAVI, 1100, end(B, 'well')))).toBeNull();
  });

  it('keeps the first card: neither the writer nor others can replace it', () => {
    const list = deriveCasualties(
      [
        msg(RAVI, 1000, hurt(A)),
        msg(RAVI, 1100, hurt(A, look(), 'Nothing')),
        msg(KUMAR, 1200, hurt(A, look(), 'Other')),
      ],
      TEAM
    );
    expect(list.map((c) => [c.name, c.what])).toEqual([
      ['Ravi', 'Fell'],
      ['Kumar', 'Other'],
    ]);
  });

  it('puts the serious ones first, then the one not looked at for the longest time', () => {
    const open = deriveFieldStatus(
      [
        msg(RAVI, 1300, hurt(A, look({ awake: 'A' }), 'New')),
        msg(RAVI, 1000, hurt(B, look({ awake: 'A' }), 'Old')),
        msg(RAVI, 1400, hurt('0000000c', look({ breathing: 'bad' }), 'Bad')),
        msg(RAVI, 1400, hurt('0000000d', look(), 'Gone')),
        msg(RAVI, 1500, end('0000000d', 'handed')),
      ],
      TEAM,
      2000
    ).hurt;
    expect(open.map((c) => c.what)).toEqual(['Bad', 'Old', 'New']);
  });

  it('names the first aid card that is needed now', () => {
    const aid = (awake: HurtCheck['awake'], breathing: HurtCheck['breathing']) => {
      const [c] = deriveCasualties([msg(RAVI, 1000, hurt(A, look({ awake, breathing })))], TEAM);
      return [aidForCasualty(c), isSerious(c)];
    };
    expect(aid('U', 'none')).toEqual(['cpr', true]);
    expect(aid('U', 'bad')).toEqual(['cpr', true]);
    expect(aid(null, 'none')).toEqual(['cpr', true]);
    expect(aid('U', 'ok')).toEqual(['recovery', true]);
    expect(aid('P', 'ok')).toEqual([null, true]);
    expect(aid('A', 'bad')).toEqual([null, true]);
    expect(aid('A', 'ok')).toEqual([null, false]);
    expect(aid(null, null)).toEqual([null, false]);
    expect(FIRST_AID_CARDS.has('cpr') && FIRST_AID_CARDS.has('recovery')).toBe(true);
  });
});

describe('handover and report', () => {
  const T = 1_800_000_000;
  const card = (from: number) =>
    msg(
      RAVI,
      from,
      encodeFieldText({
        kind: 'hurt',
        id: A,
        at: from - 600,
        what: 'Fell',
        place: 'Block B',
        who: 'Man, about 40',
        injuries: '',
        check: look({ awake: 'A', did: 'Pressed on the wound' }),
      })
    );

  it('follows ATMIST and says what nobody wrote down', () => {
    const list = [card(T), msg(KUMAR, T + 60, again(A, look({ seen: 'Pulse 90' })))];
    const text = handoverText(deriveCasualties(list, TEAM)[0], T + 600).replace(
      /\d\d:\d\d/g,
      '00:00'
    );
    expect(text).toBe(
      [
        'Handover (ATMIST)',
        'Age: Man, about 40',
        'Time: 00:00, 20 min ago',
        'What happened: Fell',
        'Injuries: not written down',
        'Signs:',
        '- 00:00 Awake and clear (Ravi)',
        '- 00:00 Pulse 90 (Kumar)',
        'Treatment:',
        '- 00:00 Pressed on the wound (Ravi)',
        'Place: Block B',
      ].join('\n')
    );
  });

  it('is in the shift report without the details of the person', () => {
    const make = (messages: FieldMessageLike[], known = messages) =>
      shiftReport({
        messages,
        members: TEAM,
        status: deriveFieldStatus(known, TEAM, T + 600),
        fromSec: T - 60,
        nowSec: T + 600,
        note: '',
        cut: false,
      }).replace(/\d\d:\d\d/g, '00:00');
    const open = make([card(T)]);
    expect(open).toContain(
      'Hurt people: 1\n- 00:00 Fell · Block B (Ravi; STILL HERE: Awake and clear)'
    );
    expect(open).not.toContain('about 40');
    const over = msg(BOSS, T + 300, end(A, 'handed', 'Fell · Block B'));
    expect(make([card(T), over])).toContain('Fell · Block B (Ravi; Handed over 00:00)');
    // Only the board, or only the closing message, still knows the card.
    expect(make([], [card(T)])).toContain('Hurt people: 1');
    expect(make([over])).toContain('- 🚑 Handed over: Fell · Block B (Boss, 00:00)');
    expect(make([])).toContain('Hurt people: 0');
  });
});
