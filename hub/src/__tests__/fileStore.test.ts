import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FILE_MAX_BYTES } from '../../../src/core/files';
import { FileStore } from '../fileStore';

const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('FileStore', () => {
  let dir: string;
  let store: FileStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wtfiles-'));
    store = new FileStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('puts a file together in any order and checks it', async () => {
    const all = bytes('hello world');
    const hash = sha(all);
    expect(await store.stat(hash)).toEqual({ state: 'missing', size: 0 });
    expect(await store.write(hash, 0, all)).toBe(false);
    expect(await store.begin(hash, all.length)).toBe(true);
    expect(await store.write(hash, 6, all.subarray(6))).toBe(true);
    expect(await store.write(hash, 6, all)).toBe(false);
    expect(await store.stat(hash)).toEqual({ state: 'partial', size: 11 });
    // Starting again keeps what is there.
    expect(await store.begin(hash, all.length)).toBe(true);
    expect(await store.write(hash, 0, all.subarray(0, 6))).toBe(true);
    expect(await store.read(hash, 0, 5)).toBeNull();
    expect(await store.finish(hash)).toBe(true);
    expect(await store.stat(hash)).toEqual({ state: 'complete', size: 11 });
    expect(await store.read(hash, 6, 100)).toEqual(all.slice(6));
    expect(await store.read(hash, 11, 1)).toBeNull();
    expect(await store.finish(hash)).toBe(true);
  });

  it('throws away a file that is not what was asked for', async () => {
    const hash = sha(bytes('good'));
    await store.begin(hash, 4);
    await store.write(hash, 0, bytes('evil'));
    expect(await store.finish(hash)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('never leaves its folder', async () => {
    writeFileSync(join(dir, 'other'), 'x');
    for (const bad of ['', 'other', '../other', `../${'a'.repeat(64)}`, 'A'.repeat(64)]) {
      expect(store.readAll(bad)).toBeNull();
      expect(await store.read(bad, 0, 1)).toBeNull();
      expect(await store.begin(bad, 1)).toBe(false);
      expect(await store.remove(bad)).toBe(false);
    }
    expect(await store.list()).toEqual([]);
    expect(readdirSync(dir)).toEqual(['other']);
  });

  it('stores, lists and deletes', async () => {
    const put = store.put(bytes('abc'));
    expect(put).toEqual({ hash: sha(bytes('abc')), size: 3 });
    const hash = put?.hash ?? '';
    utimesSync(join(dir, hash), new Date(1000), new Date(1000));
    expect(await store.list()).toEqual([{ hash, size: 3, atMs: 1000, complete: true }]);
    // The same file again counts as new.
    store.put(bytes('abc'));
    expect((await store.list())[0].atMs).toBeGreaterThan(1000);
    const half = 'e'.repeat(64);
    await store.begin(half, 5);
    expect((await store.list()).map((f) => f.complete).sort()).toEqual([false, true]);
    expect(await store.remove(hash)).toBe(true);
    expect(await store.remove(hash)).toBe(false);
    expect(await store.clear()).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses empty and too large files, and tidies up after a crash', async () => {
    expect(store.put(new Uint8Array(0))).toBeNull();
    expect(store.put(new Uint8Array(FILE_MAX_BYTES + 1))).toBeNull();
    expect(await store.begin('a'.repeat(64), FILE_MAX_BYTES + 1)).toBe(false);
    writeFileSync(join(dir, 'in-x.tmp'), 'half');
    expect(readdirSync(new FileStore(dir) && dir)).toEqual([]);
  });
});
