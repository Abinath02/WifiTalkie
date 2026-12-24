import {
  CHECK_IN_GRACE_SEC,
  CHECK_IN_KEEP_SEC,
  REMINDERS_MAX,
  checkInReminders,
  deriveFieldStatus,
  deriveHeadcount,
  encodeFieldText,
  fieldDisplayText,
  fieldReminders,
  parseFieldText,
  type CheckInState,
  type FieldMember,
  type FieldMessageLike,
} from '../index';

const M = (id: string, name: string, leads: boolean, isSelf = false): FieldMember => ({
  peerIdHex: id,
  name,
  leads,
  isSelf,
});
const BOSS = M('aa', 'Boss', true, true);
const RAVI = M('bb', 'Ravi', false);
const TEAM = [BOSS, RAVI];
const AS_RAVI = [M('aa', 'Boss', true), M('bb', 'Ravi', false, true)];

let seq = 0;
const msg = (from: FieldMember, claimedAt: number, text: string): FieldMessageLike => ({
  authorPeerId: from.peerIdHex,
  authorName: from.name,
  seq: (seq += 1),
  claimedAt,
  text,
});
const site = (checkInMin: number) =>
  encodeFieldText({
    kind: 'site',
    site: {
      field: 'mine',
      emergencyPhone: '',
      meetingPoint: '',
      medical: '',
      notes: '',
      checkInMin,
    },
  });
const say = (state: CheckInState, rollId: string | null = null) =>
  encodeFieldText({ kind: 'checkIn', state, rollId });

describe('off duty (ADR-064)', () => {
  it('round-trips and reads well in an older app', () => {
    expect(parseFieldText(say('off'))).toEqual({ kind: 'checkIn', state: 'off', rollId: null });
    expect(fieldDisplayText(say('off'))).toBe('👋 Off duty');
  });

  it('is not late, until the next check-in', () => {
    const log = [msg(RAVI, 100, say('ok')), msg(RAVI, 200, say('off'))];
    const h = deriveHeadcount(deriveFieldStatus(log, TEAM, 99_999), TEAM, 30, 99_999);
    expect(h.rows.map((r) => [r.name, r.state])).toEqual([
      ['Boss', 'late'],
      ['Ravi', 'off'],
    ]);
    expect([h.ok, h.open, h.off]).toEqual([0, 1, 1]);
    log.push(msg(RAVI, 300, say('ok')));
    const back = deriveHeadcount(deriveFieldStatus(log, TEAM, 99_999), TEAM, 30, 99_999);
    expect(back.off).toBe(0);
    expect(back.open).toBe(2);
  });

  it('is no answer to a roll call', () => {
    const log = [
      msg(BOSS, 100, encodeFieldText({ kind: 'roll', id: '00000001' })),
      msg(RAVI, 110, say('off', '00000001')),
    ];
    const h = deriveHeadcount(deriveFieldStatus(log, TEAM, 120), TEAM, 30, 120);
    expect(h.rows.find((r) => r.name === 'Ravi')?.state).toBe('missing');
  });
});

describe('check-in reminders (ADR-064)', () => {
  const at = 1_000_000;
  const due = at + 30 * 60;
  const status = (log: FieldMessageLike[], members: FieldMember[], now = at) =>
    deriveFieldStatus(log, members, now);
  const log = (state: CheckInState, min = 30) => [
    msg(BOSS, 10, site(min)),
    msg(RAVI, at, say(state)),
  ];

  it('asks the person when it is due, and tells the leader later', () => {
    const own = checkInReminders(status(log('ok'), AS_RAVI), AS_RAVI, at, true);
    expect(own.team).toEqual([]);
    expect(own.own).toMatchObject([{ atMs: due * 1000, title: 'Time to check in' }]);
    const lead = checkInReminders(status(log('ok'), TEAM), TEAM, at, true);
    expect(lead.own).toEqual([]);
    expect(lead.team).toMatchObject([
      { atMs: (due + CHECK_IN_GRACE_SEC) * 1000, title: 'Ravi has not checked in' },
    ]);
    // The native side knows this prefix.
    expect(lead.team[0].id.startsWith('team:in:bb:')).toBe(true);
    expect(lead.team[0].id.length).toBeLessThanOrEqual(64);
  });

  it('is quiet after "Off duty", "Need help", without an interval, and before the first check-in', () => {
    for (const l of [log('off'), log('help'), log('ok', 0), [msg(BOSS, 10, site(30))]]) {
      for (const team of [TEAM, AS_RAVI]) {
        expect(fieldReminders(status(l, team), team, at, true)).toEqual([]);
      }
    }
  });

  it('calls nobody late while this phone is offline, but still reminds its owner', () => {
    expect(fieldReminders(status(log('ok'), TEAM), TEAM, at, false)).toEqual([]);
    expect(fieldReminders(status(log('ok'), AS_RAVI), AS_RAVI, at, false)).toHaveLength(1);
  });

  it('starts again with every check-in, and gives up after 12 hours', () => {
    const l = log('ok');
    const first = fieldReminders(status(l, TEAM), TEAM, at, true);
    l.push(msg(RAVI, at + 600, say('ok')));
    const second = fieldReminders(status(l, TEAM), TEAM, at + 600, true);
    expect(second).toHaveLength(1);
    expect(second[0].id).not.toBe(first[0].id);
    const end = due + 600 + CHECK_IN_KEEP_SEC;
    expect(fieldReminders(status(l, TEAM, end), TEAM, end, true)).toHaveLength(1);
    expect(fieldReminders(status(l, TEAM, end + 1), TEAM, end + 1, true)).toEqual([]);
  });

  it('says where someone is who left on a trip', () => {
    const l = [
      ...log('ok'),
      msg(
        RAVI,
        at + 60,
        encodeFieldText({
          kind: 'trip',
          id: '0000000a',
          place: 'Level 3',
          people: 1,
          backAt: at + 7200,
        })
      ),
    ];
    const lead = checkInReminders(status(l, TEAM), TEAM, at + 60, true);
    expect(lead.team[0].text).toContain('Out at Level 3 until ');
  });

  it('keeps the own reminder when there are too many', () => {
    const many = Array.from({ length: 60 }, (_, i) => M(`c${i}`, `N${i}`, false));
    const team = [BOSS, ...many];
    const l = [
      msg(BOSS, 10, site(30)),
      ...many.map((m, i) => msg(m, at + i, say('ok'))),
      msg(BOSS, at + 1000, say('ok')),
    ];
    const list = fieldReminders(status(l, team, at + 1000), team, at + 1000, true);
    expect(list).toHaveLength(REMINDERS_MAX);
    expect(list[0].title).toBe('Time to check in');
  });
});
