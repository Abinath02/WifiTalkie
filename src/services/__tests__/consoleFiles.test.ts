import { base64UrlEncode, utf8ToBytes } from '../../core/crypto/primitives';
import { encodeFileText, parseFileText } from '../../core/files';
import {
  consoleFile,
  parseUploadMeta,
  uploadText,
  watchFileStates,
  type ConsoleFileSource,
} from '../consoleFiles';
import type { FileState, FileStatus } from '../fileTransfer';

const HASH = 'c'.repeat(64);
const meta = (v: unknown) => base64UrlEncode(utf8ToBytes(JSON.stringify(v)));
const good = {
  roomId: 2,
  kind: 'photo',
  name: 'வழி.jpg',
  mime: 'image/svg+xml',
  width: 1600,
  height: 900,
  caption: 'Loose rock',
};

describe('consoleFile', () => {
  const text = (size: number) =>
    encodeFileText({
      kind: 'photo',
      hash: HASH,
      size,
      mime: 'image/jpeg',
      name: 'a.jpg',
      width: 4,
      height: 3,
    });
  const show = async (over: Partial<ConsoleFileSource>, size = 2048, isSelf = false) => {
    const f = await consoleFile(
      {
        status: () => null,
        stored: async () => false,
        mayAutoDownload: async () => true,
        fetch: async () => undefined,
        sent: () => undefined,
        ...over,
      },
      { text: text(size), isSelf, claimedAt: 1 }
    );
    return f && [f.action, f.status];
  };
  const is = (state: FileState) => (): FileStatus => ({ state, received: 5, total: 10 });

  it('says what the browser can do', async () => {
    expect(await show({ stored: async () => true })).toEqual(['open', '2 KB']);
    expect(await show({ status: is('downloading') })).toEqual(['none', 'Downloading…']);
    expect(await show({ status: is('waiting') })).toEqual([
      'retry',
      'Waiting for a teammate who has it',
    ]);
    expect(await show({}, 4 * 1024 * 1024)).toEqual(['download', 'Not loaded yet · 4.0 MB']);
    expect(await show({ mayAutoDownload: async () => false })).toEqual([
      'download',
      'Not loaded yet · 2 KB',
    ]);
  });

  it('trusts the store, not an old "complete"', async () => {
    expect(await show({ status: is('complete') }, 2048, true)).toEqual([
      'download',
      'Not loaded yet · 2 KB',
    ]);
  });

  it('is null for other messages', async () => {
    const src = {} as ConsoleFileSource;
    expect(await consoleFile(src, { text: 'hi', isSelf: false, claimedAt: 1 })).toBeNull();
  });
});

describe('uploads', () => {
  it('makes the same message as a phone', () => {
    const m = parseUploadMeta(meta(good));
    expect(m).toEqual({ ...good, mime: 'image/jpeg' });
    const text = m && uploadText(m, { hash: HASH, size: 7 });
    expect(text && parseFileText(text)).toEqual({
      caption: 'Loose rock',
      ref: {
        kind: 'photo',
        hash: HASH,
        size: 7,
        mime: 'image/jpeg',
        width: 1600,
        height: 900,
        name: 'வழி.jpg',
      },
    });
  });

  it('keeps the type of a file only when it looks like one', () => {
    const file = { ...good, kind: 'file' };
    expect(parseUploadMeta(meta({ ...file, mime: 'application/pdf' }))).toMatchObject({
      mime: 'application/pdf',
      width: 0,
      height: 0,
    });
    for (const mime of ['', 'a:b/c', 'x', 7, `a/${'b'.repeat(61)}`])
      expect(parseUploadMeta(meta({ ...file, mime }))?.mime).toBe('application/octet-stream');
  });

  it('refuses everything else', () => {
    for (const bad of [
      'null',
      { ...good, roomId: 0 },
      { ...good, roomId: 1.5 },
      { ...good, roomId: '1' },
      { ...good, kind: 'sos' },
      { ...good, name: undefined },
      { ...good, caption: 'x'.repeat(2001) },
      [],
      null,
    ])
      expect(parseUploadMeta(meta(bad))).toBeNull();
    for (const bad of ['', '!', 'e30x', base64UrlEncode(utf8ToBytes('{'))])
      expect(parseUploadMeta(bad)).toBeNull();
    expect(parseUploadMeta(meta({ ...good, width: -1, height: 1e9 }))).toMatchObject({
      width: 0,
      height: 0,
    });
    const m = parseUploadMeta(meta(good));
    expect(m && uploadText(m, { hash: 'x', size: 7 })).toBeNull();
    expect(m && uploadText(m, { hash: HASH, size: 11 * 1024 * 1024 })).toBeNull();
  });

  it('cannot smuggle a second marker in through the caption or name', () => {
    const inner = encodeFileText({ ...good, kind: 'file', hash: 'd'.repeat(64), size: 1 });
    const m = parseUploadMeta(meta({ ...good, caption: inner, name: `a\n${inner}` }));
    const text = m && uploadText(m, { hash: HASH, size: 7 });
    expect(text && parseFileText(text)?.ref.hash).toBe(HASH);
  });
});

it('tells about new states only', () => {
  let say: (hash: string, s: FileStatus) => void = () => undefined;
  const seen = jest.fn();
  watchFileStates(
    {
      subscribe: (l) => {
        say = l;
        return () => undefined;
      },
    },
    seen
  );
  const at = (state: FileState, received: number) => say(HASH, { state, received, total: 9 });
  at('downloading', 1);
  at('downloading', 2);
  at('downloading', 3);
  expect(seen).toHaveBeenCalledTimes(1);
  at('complete', 9);
  say('other', { state: 'complete', received: 1, total: 1 });
  expect(seen).toHaveBeenCalledTimes(3);
});
