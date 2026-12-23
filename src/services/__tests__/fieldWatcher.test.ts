import { encodeFieldText, type FieldStatus, type SiteInfo } from '../../core/fields';
import type { PublicMember, PublicTimelineMessage } from '../chat';
import { FIELD_DEEP_WINDOW, FIELD_WINDOW, FieldWatcher } from '../fieldWatcher';

const BOSS: PublicMember = {
  peerIdHex: 'aa'.repeat(32),
  shortIdHex: 'aa'.repeat(8),
  name: 'Boss',
  role: 2,
  isSelf: true,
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
  let main: { roomId: number; teamId: string } | null = { roomId: 1, teamId: 't1' };
  let status: FieldStatus | null = null;
  const reads: number[] = [];
  let now = 1000;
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
    main: async () => main,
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
    members: async () => [BOSS],
    sendText: async (_room, text) =>
      text.includes('FAIL')
        ? { ok: false, error: { code: 'INVALID_TEXT', message: 'x' } }
        : { ok: true, value: add(text) },
    nowSec: () => now,
    randomId: () => '0000000a',
    onStatus: (s) => {
      status = s;
    },
  });
  return {
    watcher,
    add,
    reads,
    status: () => status as FieldStatus | null,
    setMain: (m: typeof main) => {
      main = m;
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

  it('says when a text is too long', async () => {
    const t = setup();
    expect(await t.watcher.publishSite({ ...SITE, notes: 'FAIL' })).toBe('That text is too long.');
  });
});
