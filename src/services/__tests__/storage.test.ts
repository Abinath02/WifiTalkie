import { encodeFileText } from '../../core/files';
import {
  CLEARED_AT_KEY,
  FileStorage,
  KEEP_DAYS_KEY,
  type StoredFile,
  type StoredMessage,
} from '../storage';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const hash = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const text = (n: number) =>
  encodeFileText({
    kind: 'photo',
    hash: hash(n),
    size: 100,
    mime: 'image/jpeg',
    name: 'p.jpg',
    width: 1,
    height: 1,
  });
const file = (n: number, ageDays: number, complete = true): StoredFile => ({
  hash: hash(n),
  size: 100,
  atMs: NOW - ageDays * DAY,
  complete,
});

function setup(files: StoredFile[], rooms: Record<number, StoredMessage[]> = {}) {
  const prefs = new Map<string, string>();
  const state = {
    now: NOW,
    files,
    forgotten: [] as (readonly string[] | undefined)[],
    active: new Set<string>(),
    brokenRoom: null as number | null,
    prefsBroken: false,
    lists: 0,
  };
  const storage = new FileStorage<number>({
    list: async () => {
      state.lists += 1;
      return state.files;
    },
    remove: async (h) => {
      const before = state.files.length;
      state.files = state.files.filter((f) => f.hash !== h);
      return state.files.length < before;
    },
    clear: async () => state.files.splice(0).length,
    forget: (hashes) => state.forgotten.push(hashes),
    isActive: (h) => state.active.has(h),
    roomIds: async () => Object.keys(rooms).map(Number),
    page: async (roomId, cursor, limit) => {
      if (roomId === state.brokenRoom) return null;
      const at = cursor ?? 0;
      const all = rooms[roomId];
      const next = at + limit < all.length ? at + limit : null;
      return { messages: all.slice(at, at + limit), next };
    },
    prefs: {
      get: async (k) => {
        if (state.prefsBroken) throw new Error('db');
        return prefs.get(k) ?? null;
      },
      set: async (k, v) => {
        if (state.prefsBroken) return false;
        if (v === null) prefs.delete(k);
        else prefs.set(k, v);
        return true;
      },
    },
    nowMs: () => state.now,
  });
  const left = () => state.files.map((f) => parseInt(f.hash.slice(0, 2), 16));
  return { storage, state, prefs, left };
}

const theirs = (n: number): StoredMessage => ({ isSelf: false, text: text(n) });
const mine = (n: number): StoredMessage => ({ isSelf: true, text: text(n) });

describe('FileStorage', () => {
  it('deletes old files of teammates; keeps new ones, own ones and unknown ones', async () => {
    const t = setup(
      [file(1, 91), file(2, 89), file(3, 91), file(4, 91), file(5, 91)],
      // 3 was sent by this phone; 4 by a teammate and by this phone in another channel.
      { 1: [theirs(1), theirs(2), mine(3), theirs(4)], 2: [mine(4)] }
    );
    expect(await t.storage.clean()).toBe(1);
    expect(t.left()).toEqual([2, 3, 4, 5]);
    expect(t.state.forgotten).toEqual([[hash(1)]]);
  });

  it('looks at the whole log, not only the newest page', async () => {
    const chat = Array.from({ length: 900 }, () => ({ isSelf: false, text: 'hi' }));
    const t = setup([file(1, 91), file(2, 91)], { 1: [theirs(2), ...chat, mine(2), theirs(1)] });
    expect(await t.storage.clean()).toBe(1);
    expect(t.left()).toEqual([2]);
  });

  it('deletes nothing when a channel cannot be read', async () => {
    const t = setup([file(1, 91)], { 1: [theirs(1)], 2: [] });
    t.state.brokenRoom = 2;
    expect(await t.storage.clean()).toBe(0);
    expect(t.left()).toEqual([1]);
  });

  it('deletes unfinished downloads after a day unless they still run', async () => {
    const t = setup([file(1, 2, false), file(2, 0.5, false), file(3, 2, false)]);
    t.state.active.add(hash(3));
    expect(await t.storage.clean()).toBe(1);
    expect(t.left()).toEqual([2, 3]);
  });

  it('uses the chosen time at once and remembers it; "always" deletes nothing', async () => {
    const t = setup([file(1, 400), file(2, 8)], { 1: [theirs(1), theirs(2)] });
    expect(await t.storage.keepDays()).toBe(90);
    expect(await t.storage.setKeepDays(0)).toBe(true);
    expect(t.left()).toEqual([1, 2]);
    expect(await t.storage.setKeepDays(7)).toBe(true);
    expect(t.left()).toEqual([]);
    expect(t.prefs.get(KEEP_DAYS_KEY)).toBe('7');
    expect(await t.storage.keepDays()).toBe(7);
    t.prefs.set(KEEP_DAYS_KEY, 'junk');
    expect(await setup([]).storage.keepDays()).toBe(90);
  });

  it('does not fetch by itself what is over its time or was deleted', async () => {
    const t = setup([file(1, 0)]);
    const at = (days: number) => (NOW - days * DAY) / 1000;
    expect(await t.storage.mayAutoDownload(at(89))).toBe(true);
    expect(await t.storage.mayAutoDownload(at(91))).toBe(false);
    await t.storage.setKeepDays(0);
    expect(await t.storage.mayAutoDownload(at(4000))).toBe(true);

    expect(await t.storage.deleteAll()).toBe(true);
    expect(t.left()).toEqual([]);
    expect(t.state.forgotten).toEqual([undefined]);
    expect(await t.storage.mayAutoDownload(at(0))).toBe(false);
    expect(await t.storage.mayAutoDownload(at(0) + 1)).toBe(true);
  });

  it('starts fresh for a new team', async () => {
    const t = setup([file(1, 0), file(2, 0)]);
    await t.storage.deleteAll();
    t.state.files = [file(3, 0)];
    await t.storage.wipeForNewTeam();
    expect(t.left()).toEqual([]);
    expect(t.prefs.has(CLEARED_AT_KEY)).toBe(false);
    expect(await t.storage.mayAutoDownload(NOW / 1000)).toBe(true);
  });

  it('deletes nothing and fetches nothing when the settings cannot be read', async () => {
    const t = setup([file(1, 400)], { 1: [theirs(1)] });
    t.state.prefsBroken = true;
    expect(await t.storage.clean()).toBe(0);
    expect(await t.storage.deleteAll()).toBe(false);
    expect(await t.storage.setKeepDays(7)).toBe(false);
    expect(await t.storage.mayAutoDownload(NOW / 1000)).toBe(false);
    expect(t.left()).toEqual([1]);
    t.state.prefsBroken = false;
    expect(await t.storage.clean()).toBe(1);
  });

  it('counts files and bytes, and cleans up only every few hours', async () => {
    const t = setup([file(1, 0), file(2, 0, false)]);
    expect(await t.storage.usage()).toEqual({ files: 1, bytes: 200 });
    t.state.lists = 0;
    await t.storage.cleanIfDue();
    await t.storage.cleanIfDue();
    expect(t.state.lists).toBe(1);
    t.state.now += 7 * 60 * 60 * 1000;
    await t.storage.cleanIfDue();
    expect(t.state.lists).toBe(2);
  });
});
