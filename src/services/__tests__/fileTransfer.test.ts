import { sha256 } from '@noble/hashes/sha2.js';

import { bytesToHex } from '../../core/protocol';
import {
  decodeFilesMessage,
  encodeFilesMessage,
  FILE_CHUNK_BYTES,
  FILE_MAX_STRIKES,
  FILE_REQUEST_TIMEOUT_MS,
  FILE_RETRY_MS,
  FileTransferService,
  type BlobStoreLike,
  type FileStatus,
} from '../fileTransfer';
import { LinkChannel, type LinkChannelListener, type LinkLifecycleEvent } from '../link';

jest.mock('../engine', () => ({}));

class MemStore implements BlobStoreLike {
  complete = new Map<string, Uint8Array>();
  partial = new Map<string, Uint8Array>();
  async stat(hash: string) {
    const c = this.complete.get(hash);
    if (c) return { state: 'complete' as const, size: c.byteLength };
    const p = this.partial.get(hash);
    return p
      ? { state: 'partial' as const, size: p.byteLength }
      : { state: 'missing' as const, size: 0 };
  }
  async read(hash: string, offset: number, length: number) {
    const c = this.complete.get(hash);
    return c ? c.slice(offset, offset + length) : null;
  }
  async begin(hash: string, size: number) {
    this.partial.set(hash, new Uint8Array(size));
    return true;
  }
  async write(hash: string, offset: number, bytes: Uint8Array) {
    const p = this.partial.get(hash);
    if (!p || offset + bytes.byteLength > p.byteLength) return false;
    p.set(bytes, offset);
    return true;
  }
  async finish(hash: string) {
    const p = this.partial.get(hash);
    this.partial.delete(hash);
    if (!p || bytesToHex(sha256(p)) !== hash) return false;
    this.complete.set(hash, p);
    return true;
  }
  put(bytes: Uint8Array): string {
    const hash = bytesToHex(sha256(bytes));
    this.complete.set(hash, bytes);
    return hash;
  }
}

/** Two or more phones joined by in-memory links. */
class Net {
  phones = new Map<string, Phone>();
  links: { linkId: string; a: string; b: string; up: boolean }[] = [];
  connect(a: string, b: string): string {
    const linkId = `L${this.links.length + 1}`;
    this.links.push({ linkId, a, b, up: true });
    for (const [me, other] of [
      [a, b],
      [b, a],
    ]) {
      this.phones
        .get(me)
        ?.lifecycle.forEach((l) =>
          l({ type: 'established', linkId, peerIdHex: other, role: 'INITIATOR' as never })
        );
    }
    return linkId;
  }
  close(linkId: string): void {
    const l = this.links.find((x) => x.linkId === linkId);
    if (!l) return;
    l.up = false;
    for (const me of [l.a, l.b]) {
      this.phones
        .get(me)
        ?.lifecycle.forEach((f) => f({ type: 'closed', linkId, peerIdHex: null, reason: 'TEST' }));
    }
  }
}

class Phone {
  store = new MemStore();
  listeners: LinkChannelListener[] = [];
  lifecycle: ((e: LinkLifecycleEvent) => void)[] = [];
  sent = 0;
  /** When set, GET requests are swallowed (a dead peer). */
  silent = false;
  /** When set, DATA bytes are corrupted. */
  corrupt = false;
  /** This many outgoing DATA messages are lost (a busy link). */
  dropData = 0;
  service: FileTransferService;
  constructor(
    readonly id: string,
    readonly net: Net
  ) {
    net.phones.set(id, this);
    this.service = new FileTransferService({
      link: {
        subscribeChannel: (ch, l) => {
          expect(ch).toBe(LinkChannel.FILES);
          this.listeners.push(l);
          return () => undefined;
        },
        subscribeLifecycle: (l) => {
          this.lifecycle.push(l);
          return () => undefined;
        },
        getEstablishedLinks: () =>
          net.links
            .filter((x) => x.up && (x.a === id || x.b === id))
            .map((x) => ({ linkId: x.linkId, peerIdHex: x.a === id ? x.b : x.a })),
        sendChannelMessage: async (linkId, _ch, body) => {
          const l = net.links.find((x) => x.linkId === linkId && x.up);
          if (!l) return { ok: false, reason: 'NO_LINK' };
          this.sent += 1;
          const other = net.phones.get(l.a === id ? l.b : l.a)!;
          if (other.silent && decodeFilesMessage(body)?.op === 'get') return { ok: true };
          if (this.dropData > 0 && decodeFilesMessage(body)?.op === 'data') {
            this.dropData -= 1;
            return { ok: true };
          }
          let out = body;
          if (this.corrupt && decodeFilesMessage(body)?.op === 'data') {
            out = body.slice();
            out[out.byteLength - 1] ^= 0xff;
          }
          queueMicrotask(() => other.listeners.forEach((f) => f(linkId, out, id)));
          return { ok: true };
        },
      },
      store: this.store,
    });
    this.service.start();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
}

function bytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i += 1) {
    s = (s * 1103515245 + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

describe('FILES codec', () => {
  const hash = 'cd'.repeat(32);
  it('round-trips every op', () => {
    for (const m of [
      { op: 'get' as const, hash, offset: FILE_CHUNK_BYTES, length: 100 },
      { op: 'data' as const, hash, offset: 0, total: 3, bytes: new Uint8Array([1, 2, 3]) },
      { op: 'missing' as const, hash },
    ]) {
      expect(decodeFilesMessage(encodeFilesMessage(m))).toEqual(m);
    }
  });
  it('rejects malformed bodies', () => {
    const get = encodeFilesMessage({ op: 'get', hash, offset: 0, length: 1 });
    expect(decodeFilesMessage(get.slice(0, 10))).toBeNull();
    expect(decodeFilesMessage(Uint8Array.of(2, ...get.slice(1)))).toBeNull();
    expect(decodeFilesMessage(Uint8Array.of(...get, 0))).toBeNull();
    const bad = get.slice();
    bad[1] = 9;
    expect(decodeFilesMessage(bad)).toBeNull();
    expect(() => encodeFilesMessage({ op: 'missing', hash: 'xyz' })).toThrow();
  });
});

describe('FileTransferService', () => {
  it('downloads a multi-chunk file from the author and reports progress', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    const data = bytes(FILE_CHUNK_BYTES * 5 + 123);
    const hash = a.store.put(data);
    net.connect('aa', 'bb');
    const seen: FileStatus[] = [];
    b.service.subscribe((h, s) => h === hash && seen.push(s));

    await b.service.ensure({ hash, size: data.byteLength }, 'aa');
    await settle();

    expect(b.store.complete.get(hash)).toEqual(data);
    expect(b.service.getStatus(hash)?.state).toBe('complete');
    expect(seen.at(-1)?.state).toBe('complete');
    expect(seen.some((s) => s.state === 'downloading' && s.received > 0)).toBe(true);
    expect(a.service.servedCount()).toBe(6);
  });

  it('is already complete when the store has the file', async () => {
    const net = new Net();
    const b = new Phone('bb', net);
    const hash = b.store.put(bytes(10));
    expect(await b.service.ensure({ hash, size: 10 })).toBe('complete');
    expect(b.sent).toBe(0);
  });

  it('forgets a deleted file: a running download ends, and a tap gets it again', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    const data = bytes(FILE_CHUNK_BYTES * 9);
    const hash = a.store.put(data);
    const ref = { hash, size: data.byteLength };
    net.connect('aa', 'bb');
    await b.service.ensure(ref, 'aa');
    expect(b.service.isActive(hash)).toBe(true);
    b.service.forget();
    b.store.partial.clear();
    const seen: FileStatus[] = [];
    b.service.subscribe((_h, s) => seen.push(s));
    await settle();
    expect(b.service.isActive(hash)).toBe(false);
    expect(b.service.getStatus(hash)).toBeNull();
    expect(seen).toEqual([]);
    expect(b.store.complete.size).toBe(0);

    await b.service.ensure(ref, 'aa');
    await settle();
    expect(b.store.complete.get(hash)).toEqual(data);

    // Deleted later: known as gone, and it can come back once more.
    b.store.complete.clear();
    b.service.forget([hash]);
    expect(b.service.getStatus(hash)).toBeNull();
    await b.service.ensure(ref, 'aa');
    await settle();
    expect(b.store.complete.get(hash)).toEqual(data);
  });

  it('waits without links and resumes when one comes up', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    const data = bytes(1000);
    const hash = a.store.put(data);
    expect(await b.service.ensure({ hash, size: 1000 }, 'aa')).toBe('waiting');
    net.connect('aa', 'bb');
    await settle();
    expect(b.service.getStatus(hash)?.state).toBe('complete');
  });

  it('gets the file from another teammate when the author lacks it', async () => {
    const net = new Net();
    new Phone('aa', net);
    const b = new Phone('bb', net);
    const c = new Phone('cc', net);
    const data = bytes(FILE_CHUNK_BYTES + 5, 7);
    const hash = c.store.put(data);
    net.connect('aa', 'bb');
    net.connect('bb', 'cc');
    await b.service.ensure({ hash, size: data.byteLength }, 'aa');
    await settle();
    expect(b.store.complete.get(hash)).toEqual(data);
  });

  it('rejects corrupted bytes and fetches clean ones elsewhere', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    const c = new Phone('cc', net);
    const data = bytes(5000, 3);
    a.store.put(data);
    const hash = c.store.put(data);
    a.corrupt = true;
    net.connect('aa', 'bb');
    net.connect('bb', 'cc');
    await b.service.ensure({ hash, size: 5000 }, 'aa');
    await settle();
    expect(b.store.complete.get(hash)).toEqual(data);
  });

  it('fails over when a source stops answering', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    try {
      const net = new Net();
      const a = new Phone('aa', net);
      const b = new Phone('bb', net);
      const c = new Phone('cc', net);
      const data = bytes(3000, 9);
      a.store.put(data);
      const hash = c.store.put(data);
      a.silent = true;
      net.connect('aa', 'bb');
      net.connect('bb', 'cc');
      await b.service.ensure({ hash, size: 3000 }, 'aa');
      await settle();
      expect(b.service.getStatus(hash)?.state).toBe('downloading');
      // Asked again on the same link until the strikes run out, then the other source.
      for (let s = 0; s < FILE_MAX_STRIKES; s += 1) {
        jest.advanceTimersByTime(FILE_REQUEST_TIMEOUT_MS + 1);
        await settle();
        if (s < FILE_MAX_STRIKES - 1) expect(b.store.complete.has(hash)).toBe(false);
        jest.advanceTimersByTime(1000);
        await settle();
      }
      expect(b.store.complete.get(hash)).toEqual(data);
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks again on the same link when a chunk is lost', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    try {
      const net = new Net();
      const a = new Phone('aa', net);
      const b = new Phone('bb', net);
      const data = bytes(FILE_CHUNK_BYTES * 4 + 77, 11);
      const hash = a.store.put(data);
      a.dropData = 2;
      net.connect('aa', 'bb');
      await b.service.ensure({ hash, size: data.byteLength }, 'aa');
      await settle();
      expect(b.store.complete.has(hash)).toBe(false);
      jest.advanceTimersByTime(FILE_REQUEST_TIMEOUT_MS + 1000);
      await settle();
      expect(b.store.complete.get(hash)).toEqual(data);
    } finally {
      jest.useRealTimers();
    }
  });

  it('tries the linked teammates again after waiting', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    try {
      const net = new Net();
      const a = new Phone('aa', net);
      const b = new Phone('bb', net);
      const data = bytes(2000, 13);
      const hash = a.store.put(data);
      a.silent = true;
      net.connect('aa', 'bb');
      await b.service.ensure({ hash, size: 2000 }, 'aa');
      for (let s = 0; s < FILE_MAX_STRIKES; s += 1) {
        jest.advanceTimersByTime(FILE_REQUEST_TIMEOUT_MS + 1000);
        await settle();
      }
      expect(b.service.getStatus(hash)?.state).toBe('waiting');
      a.silent = false;
      jest.advanceTimersByTime(FILE_RETRY_MS + 1);
      await settle();
      expect(b.store.complete.get(hash)).toEqual(data);
    } finally {
      jest.useRealTimers();
    }
  });

  it('resumes after the link drops mid-transfer', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    const data = bytes(FILE_CHUNK_BYTES * 3, 5);
    const hash = a.store.put(data);
    a.silent = true;
    const l1 = net.connect('aa', 'bb');
    await b.service.ensure({ hash, size: data.byteLength }, 'aa');
    net.close(l1);
    await settle();
    expect(b.service.getStatus(hash)?.state).toBe('waiting');
    a.silent = false;
    net.connect('aa', 'bb');
    await settle();
    expect(b.store.complete.get(hash)).toEqual(data);
  });

  it('answers MISSING for files it does not hold or bad requests', async () => {
    const net = new Net();
    const a = new Phone('aa', net);
    const b = new Phone('bb', net);
    net.connect('aa', 'bb');
    const got: string[] = [];
    b.listeners.push((_l, body) => got.push(decodeFilesMessage(body)?.op ?? 'bad'));
    const hash = a.store.put(bytes(100));
    for (const m of [
      { op: 'get' as const, hash: 'ee'.repeat(32), offset: 0, length: 10 },
      { op: 'get' as const, hash, offset: 7, length: 10 },
      { op: 'get' as const, hash, offset: 0, length: FILE_CHUNK_BYTES + 1 },
    ]) {
      a.listeners.forEach((f) => f('L1', encodeFilesMessage(m), 'bb'));
    }
    await settle();
    expect(got).toEqual(['missing', 'missing', 'missing']);
  });

  it('rejects refs with a bad hash or size', async () => {
    const b = new Phone('bb', new Net());
    expect(await b.service.ensure({ hash: 'nope', size: 1 })).toBe('failed');
    expect(await b.service.ensure({ hash: 'ab'.repeat(32), size: 0 })).toBe('failed');
  });
});
