import {
  encodeFieldText,
  type EvacuationAlarm,
  type FieldStatus,
  type Reminder,
  type SiteInfo,
} from '../../core/fields';
import type { PublicMember, PublicTimelineMessage } from '../chat';
import {
  FIELD_DEEP_EVERY_SEC,
  FIELD_DEEP_WINDOW,
  FIELD_WINDOW,
  FieldWatcher,
} from '../fieldWatcher';

const BOSS: PublicMember = {
  peerIdHex: 'aa'.repeat(32),
  shortIdHex: 'aa'.repeat(8),
  name: 'Boss',
  role: 2,
  isSelf: true,
};
const MATE: PublicMember = {
  ...BOSS,
  peerIdHex: 'bb'.repeat(32),
  shortIdHex: 'bb'.repeat(8),
  name: 'Mate',
  role: 1,
  isSelf: false,
};
const SITE: SiteInfo = {
  field: 'mine',
  emergencyPhone: '119',
  meetingPoint: '',
  medical: '',
  notes: '',
  checkInMin: 0,
};

function setup() {
  /** Newest first, like the real timeline. */
  let log: PublicTimelineMessage[] = [];
  let seq = 0;
  let main: { roomId: number; teamId: string } | null | 'broken' = { roomId: 1, teamId: 't1' };
  let status: FieldStatus | null = null;
  let reminders: Reminder[] = [];
  const alarms: (EvacuationAlarm | null)[] = [];
  const reads: number[] = [];
  let now = 1000;
  let online = true;
  const add = (text: string) => {
    seq += 1;
    now += 1;
    const m: PublicTimelineMessage = {
      roomId: 1,
      authorPeerId: BOSS.peerIdHex,
      authorName: 'Boss',
      isSelf: true,
      seq,
      claimedAt: now,
      text,
      entryHashPrefix: `h${seq}`,
    };
    log = [m, ...log];
    return m;
  };
  const watcher = new FieldWatcher({
    main: async () => {
      if (main === 'broken') throw new Error('key store');
      return main;
    },
    timeline: async (_room, cursor, limit) => {
      const from = cursor == null ? 0 : (cursor as unknown as { at: number }).at;
      reads.push(from);
      const next = from + limit;
      return {
        ok: true,
        value: {
          messages: log.slice(from, next),
          nextCursor: next < log.length ? ({ at: next } as never) : null,
        },
      };
    },
    members: async () => [BOSS, MATE],
    sendText: async (_room, text) =>
      text.includes('FAIL')
        ? { ok: false, error: { code: 'INVALID_TEXT', message: 'x' } }
        : { ok: true, value: add(text) },
    nowSec: () => now,
    randomId: () => '0000000a',
    onStatus: (s) => {
      status = s;
    },
    online: () => online,
    onReminders: (r) => {
      reminders = r;
    },
    onAlarm: (a) => alarms.push(a),
  });
  return {
    watcher,
    add,
    reads,
    status: () => status as FieldStatus | null,
    reminders: () => reminders,
    alarms,
    /** A message of somebody else. */
    addFrom: (peer: string, text: string) => {
      const m = add(text);
      log = [{ ...m, authorPeerId: peer, authorName: 'Mate', isSelf: false }, ...log.slice(1)];
    },
    wait: (sec: number) => {
      now += sec;
    },
    now: () => now,
    setOnline: (v: boolean) => {
      online = v;
    },
    setMain: (m: typeof main) => {
      main = m;
    },
    insertOld: (text: string) => {
      const m = add(text);
      log = [...log.slice(1), { ...m, claimedAt: 1 }];
    },
    clear: () => {
      log = [];
    },
  };
}

describe('FieldWatcher (ADR-061)', () => {
  it('runs a roll call: start, answer with its id, end', async () => {
    const t = setup();
    expect(await t.watcher.startRollCall()).toBeNull();
    expect(t.status()?.roll?.id).toBe('0000000a');
    expect(await t.watcher.checkIn('ok')).toBeNull();
    expect(t.status()?.roll?.answers.get(BOSS.peerIdHex)?.state).toBe('ok');
    expect(await t.watcher.endRollCall()).toBeNull();
    expect(t.status()?.roll).toBeNull();
    expect(await t.watcher.endRollCall()).toBeNull();
  });

  it('keeps the site info when newer messages push it out of the window', async () => {
    const t = setup();
    expect(await t.watcher.publishSite(SITE)).toBeNull();
    for (let i = 0; i < FIELD_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.status()?.site?.site.emergencyPhone).toBe('119');
    await t.watcher.publishSite({ ...SITE, emergencyPhone: '112' });
    expect(t.status()?.site?.site.emergencyPhone).toBe('112');
  });

  it('searches the old part of the log once, not on every message', async () => {
    const t = setup();
    t.add(encodeFieldText({ kind: 'site', site: SITE }));
    for (let i = 0; i < FIELD_WINDOW * 2; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.status()?.site?.site.emergencyPhone).toBe('119');
    t.reads.length = 0;
    await t.watcher.refresh();
    expect(t.reads).toEqual([0]);
    expect(t.status()?.site?.site.emergencyPhone).toBe('119');
  });

  it('stops the deep search at its limit', async () => {
    const t = setup();
    for (let i = 0; i < FIELD_DEEP_WINDOW + 500; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.reads.length).toBe(FIELD_DEEP_WINDOW / FIELD_WINDOW);
  });

  it('forgets everything with another team or none', async () => {
    const t = setup();
    await t.watcher.publishSite(SITE);
    t.clear();
    t.setMain({ roomId: 1, teamId: 't2' });
    await t.watcher.refresh();
    expect(t.status()?.site).toBeNull();
    t.setMain(null);
    await t.watcher.refresh();
    expect(t.status()?.lastCheckIn.size).toBe(0);
    expect(await t.watcher.checkIn('ok')).toBe('Join a team first.');
  });

  it('leaves, takes more time, comes back; the reminders follow (ADR-063)', async () => {
    const t = setup();
    const backAt = t.now() + 3600;
    expect(await t.watcher.startTrip('North path', 3, backAt)).toBeNull();
    expect(t.status()?.trips).toMatchObject([{ place: 'North path', people: 3, backAt }]);
    expect(t.reminders()).toMatchObject([{ atMs: backAt * 1000, title: 'Are you back?' }]);
    expect(await t.watcher.extendTrip(30)).toBeNull();
    expect(t.status()?.trips[0]?.backAt).toBe(backAt + 1800);
    // Late already: the extra time counts from now.
    t.wait(6000);
    await t.watcher.extendTrip(30);
    expect(t.status()?.trips[0]?.backAt).toBeGreaterThanOrEqual(t.now() - 1 + 1800);
    expect(await t.watcher.endTrip()).toBeNull();
    expect(t.status()?.trips).toEqual([]);
    expect(t.reminders()).toEqual([]);
    expect(t.status()?.lastCheckIn.get(BOSS.peerIdHex)?.state).toBe('ok');
    expect(await t.watcher.extendTrip(30)).toBeNull();
    expect(await t.watcher.endTrip('ffffffff')).toBeNull();
  });

  it('keeps an open trip after many messages and a restart', async () => {
    const t = setup();
    await t.watcher.startTrip('Level 3', 1, t.now() + 9000);
    for (let i = 0; i < FIELD_WINDOW * 3; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.status()?.trips).toHaveLength(1);
    const fresh = setup();
    fresh.add(encodeFieldText({ kind: 'trip', id: '0000000b', place: '', people: 1, backAt: 9e6 }));
    for (let i = 0; i < FIELD_WINDOW * 3; i += 1) fresh.add(`m${i}`);
    await fresh.watcher.refresh();
    expect(fresh.status()?.trips).toHaveLength(1);
    // Ended in the window, while the start lies far behind it.
    await fresh.watcher.endTrip();
    expect(fresh.status()?.trips).toEqual([]);
    for (let i = 0; i < FIELD_WINDOW + 1; i += 1) fresh.add(`n${i}`);
    await fresh.watcher.refresh();
    expect(fresh.status()?.trips).toEqual([]);
  });

  it('reminds of the check-in after many messages, until "Off duty" (ADR-064)', async () => {
    const t = setup();
    await t.watcher.publishSite({ ...SITE, checkInMin: 30 });
    expect(t.reminders()).toEqual([]);
    await t.watcher.checkIn('ok');
    const due = (t.now() + 1800) * 1000;
    expect(t.reminders()).toMatchObject([{ atMs: due, title: 'Time to check in' }]);
    for (let i = 0; i < FIELD_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.reminders()).toMatchObject([{ atMs: due }]);
    t.setOnline(false);
    await t.watcher.refresh();
    expect(t.reminders()).toMatchObject([{ atMs: due }]);
    await t.watcher.checkIn('off');
    expect(t.reminders()).toEqual([]);
    expect(t.status()?.lastCheckIn.get(BOSS.peerIdHex)?.state).toBe('off');
  });

  it('keeps a running roll call and its answers after many messages', async () => {
    const t = setup();
    await t.watcher.startRollCall();
    await t.watcher.checkIn('help');
    for (let i = 0; i < FIELD_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    expect(t.status()?.roll?.answers.get(BOSS.peerIdHex)?.state).toBe('help');
    await t.watcher.endRollCall();
    for (let i = 0; i < FIELD_WINDOW + 5; i += 1) t.add(`n${i}`);
    await t.watcher.refresh();
    expect(t.status()?.roll).toBeNull();
  });

  it('finds a trip that a late sync put behind the newest messages', async () => {
    const t = setup();
    for (let i = 0; i < FIELD_WINDOW + 50; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    t.insertOld(
      encodeFieldText({ kind: 'trip', id: '0000000c', place: '', people: 1, backAt: 9e6 })
    );
    await t.watcher.refresh();
    expect(t.status()?.trips).toEqual([]);
    t.wait(FIELD_DEEP_EVERY_SEC + 1);
    await t.watcher.refresh();
    expect(t.status()?.trips).toHaveLength(1);
  });

  it('keeps board and reminders when the identity cannot be read', async () => {
    const t = setup();
    await t.watcher.startTrip('', 1, t.now() + 900);
    t.setMain('broken');
    await t.watcher.refresh();
    expect(t.status()?.trips).toHaveLength(1);
    expect(t.reminders()).toHaveLength(1);
  });

  it('warns of a danger, keeps it after many messages, and closes it (ADR-065)', async () => {
    const t = setup();
    expect(await t.watcher.reportDanger('  ', 'Shaft 2', 'stop')).toBe('Say what is dangerous.');
    expect(await t.watcher.reportDanger('Gas', 'Shaft 2', 'stop')).toBeNull();
    for (let i = 0; i < FIELD_DEEP_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    t.wait(FIELD_DEEP_EVERY_SEC + 1);
    await t.watcher.refresh();
    expect(t.status()?.dangers).toMatchObject([{ what: 'Gas', place: 'Shaft 2', level: 'stop' }]);
    expect(await t.watcher.report(8, '')).toContain('KEEP OUT: Gas · Shaft 2');
    expect(await t.watcher.endDanger('0000000a')).toBeNull();
    expect(t.status()?.dangers).toEqual([]);
    expect(await t.watcher.endDanger('0000000a')).toBeNull();
    expect(await t.watcher.report(8, '')).toContain('Danger is over: Gas · Shaft 2');
  });

  it('writes down supplies, asks for more once and takes them off (ADR-074)', async () => {
    const t = setup();
    await t.watcher.refresh();
    const water = { what: 'Water', place: 'Gate', amount: '20 l', level: 'ok' as const };
    expect(await t.watcher.saveSupply(null, { ...water, what: ' ' })).toBe('Say what it is.');
    expect(await t.watcher.saveSupply('0000000f', water)).toMatch(/took that off/);
    expect(await t.watcher.saveSupply(null, water)).toBeNull();
    const id = t.status()?.supplies[0].id ?? '';
    // Written down a second time: the same item, not another one.
    expect(
      await t.watcher.saveSupply(null, { ...water, what: 'water ', amount: '', level: 'out' })
    ).toBeNull();
    expect(t.status()?.supplies).toMatchObject([{ id, level: 'out', amount: '' }]);

    expect(await t.watcher.askForSupply(id)).toBeNull();
    expect(t.status()?.jobs).toMatchObject([
      { what: 'Bring more: water', place: 'Gate', urgent: true },
    ]);
    expect(await t.watcher.askForSupply(id)).toMatch(/already/);

    // Still there when newer messages push it out of the window.
    for (let n = 0; n < FIELD_WINDOW + 5; n += 1) t.add(`chat ${n}`);
    await t.watcher.refresh();
    expect(t.status()?.supplies).toHaveLength(1);
    expect(await t.watcher.report(8, '')).toContain('water · Gate: NOTHING LEFT (Boss');

    expect(await t.watcher.removeSupply(id)).toBeNull();
    expect(t.status()?.supplies).toEqual([]);
    expect(await t.watcher.removeSupply(id)).toBeNull();
  });

  it('asks for something, keeps it after many messages, and closes it (ADR-067)', async () => {
    const t = setup();
    expect(await t.watcher.askJob(' ', '', false, null)).toBe('Say what needs doing.');
    expect(await t.watcher.askJob('Fix pump', '', false, 'ee'.repeat(32))).toMatch(/not in the/);
    expect(await t.watcher.askJob('Fix pump', 'Shaft 2', true, BOSS.peerIdHex)).toBeNull();
    const id = t.status()?.jobs[0].id ?? '';
    expect(await t.watcher.moveJob(id, 'take')).toBeNull();
    for (let i = 0; i < FIELD_DEEP_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    t.wait(FIELD_DEEP_EVERY_SEC + 1);
    await t.watcher.refresh();
    expect(t.status()?.jobs).toMatchObject([
      { what: 'Fix pump', urgent: true, doers: [{ name: BOSS.name }] },
    ]);
    expect(await t.watcher.moveJob(id, 'done')).toBeNull();
    expect(t.status()?.jobs).toEqual([]);
    expect(await t.watcher.moveJob(id, 'done')).toBe('That job is already closed.');
    expect(await t.watcher.report(8, '')).toContain('Job done: Fix pump · Shaft 2');
  });

  it('sounds once for an evacuation, until it is answered or over (ADR-071)', async () => {
    const t = setup();
    await t.watcher.refresh();
    // What an earlier run of the app left behind goes at the start, once.
    expect(t.alarms).toEqual([null]);
    await t.watcher.refresh();
    expect(t.alarms).toHaveLength(1);
    const out = (id: string) => encodeFieldText({ kind: 'out', id, why: 'Gas', meet: '' });
    t.addFrom(MATE.peerIdHex, out('0000000b'));
    await t.watcher.refresh();
    expect(t.alarms[1]?.title).toBe('EVERYBODY OUT: Gas');
    t.addFrom(MATE.peerIdHex, out('0000000c'));
    await t.watcher.refresh();
    expect(t.alarms).toHaveLength(2);
    t.watcher.silence();
    await t.watcher.refresh();
    expect(t.alarms.slice(2)).toEqual([null]);
    expect(await t.watcher.startRollCall()).toMatch(/is running/);
    expect(await t.watcher.startEvacuation('', '')).toBe('It is already running.');
    expect(await t.watcher.endRollCall()).toBeNull();
    for (let i = 0; i < FIELD_DEEP_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    t.wait(FIELD_DEEP_EVERY_SEC + 1);
    await t.watcher.refresh();
    expect(t.status()?.roll?.out?.calls).toHaveLength(2);
    expect(await t.watcher.checkIn('ok')).toBeNull();
    expect(t.status()?.roll?.answers.size).toBe(1);
    expect(await t.watcher.endEvacuation()).toBeNull();
    expect(t.status()?.roll).toBeNull();
    expect(await t.watcher.endEvacuation()).toBeNull();
  });

  it('the caller hears no siren', async () => {
    const t = setup();
    expect(await t.watcher.startEvacuation('Fire', 'Gate')).toBeNull();
    expect(t.status()?.roll?.out).toMatchObject({ why: 'Fire', meet: 'Gate' });
    expect(t.alarms).toEqual([null]);
  });

  it('writes a casualty card, keeps it and its checks after many messages (ADR-070)', async () => {
    const t = setup();
    const card = { what: 'Fell', place: 'Block B', who: '', injuries: '', minutesAgo: 5 };
    const none = { awake: null, breathing: null, seen: '', did: '' };
    expect(await t.watcher.reportHurt({ ...card, what: ' ' }, none)).toBe('Say what happened.');
    expect(await t.watcher.reportHurt(card, none)).toBeNull();
    const id = t.status()?.hurt[0].id ?? '';
    expect(await t.watcher.checkHurt(id, none)).toMatch(/^Say how/);
    expect(await t.watcher.checkHurt(id, { ...none, awake: 'V' })).toBeNull();
    for (let i = 0; i < FIELD_DEEP_WINDOW + 5; i += 1) t.add(`m${i}`);
    await t.watcher.refresh();
    t.wait(FIELD_DEEP_EVERY_SEC + 1);
    await t.watcher.refresh();
    expect(t.status()?.hurt).toMatchObject([
      { what: 'Fell', hurtAt: 700, checks: [{ awake: null }, { awake: 'V' }] },
    ]);
    expect(await t.watcher.closeHurt(id, 'handed')).toBeNull();
    expect(t.status()?.hurt).toEqual([]);
    expect(await t.watcher.closeHurt(id, 'handed')).toBe('That card is already closed.');
    expect(await t.watcher.checkHurt(id, none)).toBe('That card is already closed.');
  });

  it('reads only the time of the report, and says when that was too much', async () => {
    const t = setup();
    for (let i = 0; i < FIELD_WINDOW * 3; i += 1) t.add(`m${i}`);
    t.wait(9 * 3600);
    t.add('now');
    await t.watcher.refresh();
    t.reads.length = 0;
    expect(await t.watcher.report(8, 'Pump 4 is off')).toContain('Pump 4 is off');
    expect(t.reads).toEqual([0, 0]);
    for (let i = 0; i < FIELD_DEEP_WINDOW + 5; i += 1) t.add(`n${i}`);
    expect(await t.watcher.report(8, '')).toContain('too many messages');
    t.setMain(null);
    expect(await t.watcher.report(8, '')).toBeNull();
  });

  it('says when a text is too long', async () => {
    const t = setup();
    expect(await t.watcher.publishSite({ ...SITE, notes: 'FAIL' })).toBe('That text is too long.');
  });
});
