import { encodeFileText, type FileRef } from '../../core/files';
import { blobStoreFromNative, FileWatcher } from '../files';
import { AUTO_DOWNLOAD_MAX_BYTES } from '../fileTransfer';

jest.mock('../engine', () => ({}));

const ref = (n: number, size: number): FileRef => ({
  kind: 'photo',
  hash: n.toString(16).padStart(2, '0').repeat(32),
  size,
  mime: 'image/jpeg',
  name: `p${n}.jpg`,
  width: 10,
  height: 10,
});

describe('FileWatcher', () => {
  it('auto-downloads small files from others, skips big ones and plain text', async () => {
    const ensure = jest.fn(async () => 'complete' as const);
    const w = new FileWatcher({
      roomIds: async () => [1, 2],
      latest: async (roomId) =>
        roomId === 1
          ? [
              {
                authorPeerId: 'aa',
                isSelf: false,
                claimedAt: 1000,
                text: encodeFileText(ref(1, 1000)),
              },
              { authorPeerId: 'aa', isSelf: false, claimedAt: 1000, text: 'hello' },
              {
                authorPeerId: 'bb',
                isSelf: false,
                claimedAt: 1000,
                text: encodeFileText(ref(2, AUTO_DOWNLOAD_MAX_BYTES + 1)),
              },
            ]
          : [
              // Same file shared again in channel 2: asked once.
              {
                authorPeerId: 'cc',
                isSelf: false,
                claimedAt: 1000,
                text: encodeFileText(ref(1, 1000)),
              },
              // Own big file: still checked (it is local, so it just reads as complete).
              {
                authorPeerId: 'me',
                isSelf: true,
                claimedAt: 1000,
                text: encodeFileText(ref(3, AUTO_DOWNLOAD_MAX_BYTES + 1)),
              },
            ],
      ensure,
      mayFetch: async () => true,
    });
    await w.refresh();
    expect(ensure.mock.calls.map((c) => [(c as unknown[])[0], (c as unknown[])[1]])).toEqual([
      [ref(1, 1000), 'aa'],
      [ref(3, AUTO_DOWNLOAD_MAX_BYTES + 1), null],
    ]);
  });

  it('leaves files of old messages for a tap, but takes the same file from a newer message', async () => {
    const ensure = jest.fn(async () => 'complete' as const);
    const msg = (n: number, claimedAt: number, isSelf = false) => ({
      authorPeerId: 'aa',
      isSelf,
      claimedAt,
      text: encodeFileText(ref(n, 1000)),
    });
    const w = new FileWatcher({
      roomIds: async () => [1],
      latest: async () => [msg(1, 10), msg(2, 10, true), msg(3, 10), msg(3, 99)],
      ensure,
      mayFetch: async (at) => at > 50,
    });
    await w.refresh();
    expect(ensure.mock.calls).toEqual([[ref(3, 1000), 'aa']]);
  });

  it('coalesces refreshes that arrive while scanning', async () => {
    let scans = 0;
    let release: () => void = () => undefined;
    const w = new FileWatcher({
      roomIds: async () => {
        scans += 1;
        if (scans === 1) await new Promise<void>((r) => (release = r));
        return [];
      },
      latest: async () => [],
      ensure: async () => 'complete',
      mayFetch: async () => true,
    });
    const first = w.refresh();
    await Promise.resolve();
    void w.refresh();
    void w.refresh();
    release();
    await first;
    expect(scans).toBe(2);
  });
});

describe('blobStoreFromNative', () => {
  it('converts bytes to hex across the bridge', async () => {
    const writes: string[] = [];
    const s = blobStoreFromNative({
      stat: async () => ({ state: 'complete', size: 2 }),
      read: async () => '0aff',
      begin: async () => true,
      write: async (_h, _o, hex) => {
        writes.push(hex);
        return true;
      },
      finish: async () => true,
    });
    expect(await s.read('x', 0, 2)).toEqual(Uint8Array.of(10, 255));
    await s.write('x', 0, Uint8Array.of(1, 2));
    expect(writes).toEqual(['0102']);
  });
});
