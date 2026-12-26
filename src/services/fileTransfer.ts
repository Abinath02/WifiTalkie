import { isBlobHash } from '../core/files';
import { createLogger, type Logger } from '../core/logger';
import { bytesToHex, hexToBytes } from '../core/protocol';
import type { EngineNetActionResult } from './engine';
import {
  LinkChannel,
  type LinkChannelListener,
  type LinkChannelValue,
  type LinkLifecycleEvent,
} from './link';

/**
 * File transfer over the FILES link channel (ADR-044).
 *
 * Bytes are content-addressed by SHA-256: a chat entry (signed by its author) names the hash,
 * and any teammate that holds the complete file can serve it. The receiver pulls fixed-size
 * chunks with a small window, writes them at their offsets, and the native store only accepts
 * the file once the whole content hashes to the name it was asked for.
 *
 * Body: version(1) | op(1) | hash(32) | ...
 *   GET     offset(u32) length(u32)
 *   DATA    offset(u32) total(u32) bytes
 *   MISSING (nothing more)
 */
export const FILES_MSG_VERSION = 1;
export const FilesOp = { GET: 1, DATA: 2, MISSING: 3 } as const;
export const FILE_CHUNK_BYTES = 48 * 1024;
export const FILE_WINDOW = 4;
export const FILE_REQUEST_TIMEOUT_MS = 10_000;
export const FILE_MAX_ACTIVE = 2;
/** Timeouts or send failures in a row on one link before trying another source. */
export const FILE_MAX_STRIKES = 3;
/** With no untried source left, try the linked teammates again after this long. */
export const FILE_RETRY_MS = 5_000;
const RESEND_DELAY_MS = 500;
/** Photos and files up to this size download without a tap. */
export const AUTO_DOWNLOAD_MAX_BYTES = 3 * 1024 * 1024;

const HEADER = 2 + 32;

export type FilesMessage =
  | { op: 'get'; hash: string; offset: number; length: number }
  | { op: 'data'; hash: string; offset: number; total: number; bytes: Uint8Array }
  | { op: 'missing'; hash: string };

function putU32(out: Uint8Array, at: number, v: number): void {
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(at, v >>> 0, false);
}

function getU32(b: Uint8Array, at: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, false);
}

export function encodeFilesMessage(m: FilesMessage): Uint8Array {
  if (!isBlobHash(m.hash)) throw new RangeError('bad hash');
  const extra = m.op === 'get' ? 8 : m.op === 'data' ? 8 + m.bytes.byteLength : 0;
  const out = new Uint8Array(HEADER + extra);
  out[0] = FILES_MSG_VERSION;
  out[1] = m.op === 'get' ? FilesOp.GET : m.op === 'data' ? FilesOp.DATA : FilesOp.MISSING;
  out.set(hexToBytes(m.hash), 2);
  if (m.op === 'get') {
    putU32(out, HEADER, m.offset);
    putU32(out, HEADER + 4, m.length);
  } else if (m.op === 'data') {
    putU32(out, HEADER, m.offset);
    putU32(out, HEADER + 4, m.total);
    out.set(m.bytes, HEADER + 8);
  }
  return out;
}

/** Parses a FILES body; null when malformed. Never throws. */
export function decodeFilesMessage(body: Uint8Array): FilesMessage | null {
  if (body.byteLength < HEADER || body[0] !== FILES_MSG_VERSION) return null;
  const hash = bytesToHex(body.subarray(2, HEADER));
  switch (body[1]) {
    case FilesOp.GET:
      if (body.byteLength !== HEADER + 8) return null;
      return { op: 'get', hash, offset: getU32(body, HEADER), length: getU32(body, HEADER + 4) };
    case FilesOp.DATA:
      if (body.byteLength < HEADER + 8) return null;
      return {
        op: 'data',
        hash,
        offset: getU32(body, HEADER),
        total: getU32(body, HEADER + 4),
        bytes: body.slice(HEADER + 8),
      };
    case FilesOp.MISSING:
      return body.byteLength === HEADER ? { op: 'missing', hash } : null;
    default:
      return null;
  }
}

/** Native content-addressed store (wt-engine BlobStore), narrowed for tests. */
export interface BlobStoreLike {
  stat(hash: string): Promise<{ state: 'complete' | 'partial' | 'missing'; size: number }>;
  read(hash: string, offset: number, length: number): Promise<Uint8Array | null>;
  begin(hash: string, size: number): Promise<boolean>;
  write(hash: string, offset: number, bytes: Uint8Array): Promise<boolean>;
  /** Accepts the file only if its SHA-256 equals `hash`. */
  finish(hash: string): Promise<boolean>;
}

export interface FileTransferTransport {
  subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void;
  subscribeLifecycle(listener: (event: LinkLifecycleEvent) => void): () => void;
  sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult>;
  getEstablishedLinks(): { linkId: string; peerIdHex: string }[];
}

export interface FileTransferDeps {
  link: FileTransferTransport;
  store: BlobStoreLike;
  logger?: Logger;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type FileState = 'queued' | 'downloading' | 'waiting' | 'complete' | 'failed';

export interface FileStatus {
  state: FileState;
  received: number;
  total: number;
}

interface Download {
  hash: string;
  size: number;
  preferPeerHex: string | null;
  chunkCount: number;
  done: boolean[];
  doneCount: number;
  inFlight: Map<number, unknown>;
  /** Chunks received and being written (not re-requested meanwhile). */
  writing: Set<number>;
  linkId: string | null;
  tried: Set<string>;
  state: FileState;
  hashFailures: number;
  /** Lost chunks in a row on the current link (a lost chunk is re-asked on the same link). */
  strikes: number;
  retryTimer: unknown;
}

const MAX_HASH_FAILURES = 3;

export class FileTransferService {
  private readonly link: FileTransferTransport;
  private readonly store: BlobStoreLike;
  private readonly logger: Logger;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly downloads = new Map<string, Download>();
  private readonly complete = new Set<string>();
  private readonly listeners = new Set<(hash: string, status: FileStatus) => void>();
  private readonly unsubs: (() => void)[] = [];
  private served = 0;

  public constructor(deps: FileTransferDeps) {
    this.link = deps.link;
    this.store = deps.store;
    this.logger = deps.logger ?? createLogger('services/fileTransfer');
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  public start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.FILES, (linkId, body) => {
        void this.onMessage(linkId, body);
      })
    );
    this.unsubs.push(this.link.subscribeLifecycle((e) => this.onLifecycle(e)));
  }

  public stop(): void {
    for (const u of this.unsubs.splice(0)) u();
    for (const d of this.downloads.values()) {
      this.clearInFlight(d);
      if (d.retryTimer !== null) this.clearTimer(d.retryTimer);
      d.retryTimer = null;
    }
  }

  public subscribe(listener: (hash: string, status: FileStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getStatus(hash: string): FileStatus | null {
    if (this.complete.has(hash)) return { state: 'complete', received: 0, total: 0 };
    const d = this.downloads.get(hash);
    return d ? this.statusOf(d) : null;
  }

  public servedCount(): number {
    return this.served;
  }

  /** Marks a file this phone created (it is already in the store). */
  public markComplete(hash: string, size: number): void {
    this.complete.add(hash);
    this.emit(hash, { state: 'complete', received: size, total: size });
  }

  /** True while a file is being downloaded or waits for a source. */
  public isActive(hash: string): boolean {
    const d = this.downloads.get(hash);
    return d !== undefined && d.state !== 'failed';
  }

  /** The files (all when omitted) are deleted from this phone (ADR-068): their downloads end. */
  public forget(hashes?: readonly string[]): void {
    for (const hash of hashes ?? [...this.complete, ...this.downloads.keys()]) {
      this.complete.delete(hash);
      const d = this.downloads.get(hash);
      if (!d) continue;
      this.clearInFlight(d);
      if (d.retryTimer !== null) this.clearTimer(d.retryTimer);
      d.retryTimer = null;
      d.state = 'failed';
      this.downloads.delete(hash);
    }
    void this.schedule();
  }

  /**
   * Makes sure the file is (or becomes) present. Returns the state after the call.
   * `preferPeerHex` (usually the author) is asked first when linked.
   */
  public async ensure(
    ref: { hash: string; size: number },
    preferPeerHex: string | null = null
  ): Promise<FileState> {
    const { hash, size } = ref;
    if (!isBlobHash(hash) || !Number.isInteger(size) || size <= 0) return 'failed';
    if (this.complete.has(hash)) return 'complete';
    const existing = this.downloads.get(hash);
    if (existing && existing.state !== 'failed') return existing.state;

    const st = await this.store.stat(hash);
    if (st.state === 'complete') {
      this.markComplete(hash, st.size);
      return 'complete';
    }
    const again = this.downloads.get(hash);
    if (again && again.state !== 'failed') return again.state;

    const chunkCount = Math.ceil(size / FILE_CHUNK_BYTES);
    const d: Download = {
      hash,
      size,
      preferPeerHex: preferPeerHex?.toLowerCase() ?? null,
      chunkCount,
      done: new Array<boolean>(chunkCount).fill(false),
      doneCount: 0,
      inFlight: new Map(),
      writing: new Set(),
      linkId: null,
      tried: new Set(),
      state: 'queued',
      hashFailures: 0,
      strikes: 0,
      retryTimer: null,
    };
    this.downloads.set(hash, d);
    this.emit(hash, this.statusOf(d));
    await this.schedule();
    return d.state;
  }

  private statusOf(d: Download): FileStatus {
    const received = Math.min(d.size, d.doneCount * FILE_CHUNK_BYTES);
    return { state: d.state, received, total: d.size };
  }

  private emit(hash: string, status: FileStatus): void {
    for (const l of this.listeners) {
      try {
        l(hash, status);
      } catch {
        // listener errors never break transfers
      }
    }
  }

  private setState(d: Download, state: FileState): void {
    d.state = state;
    this.emit(d.hash, this.statusOf(d));
  }

  /** Starts queued downloads up to FILE_MAX_ACTIVE. */
  private async schedule(): Promise<void> {
    let active = 0;
    for (const d of this.downloads.values()) if (d.state === 'downloading') active += 1;
    for (const d of this.downloads.values()) {
      if (active >= FILE_MAX_ACTIVE) break;
      if (d.state !== 'queued') continue;
      active += 1;
      d.state = 'downloading';
      const ok = await this.store.begin(d.hash, d.size);
      if (this.downloads.get(d.hash) !== d) {
        active -= 1;
        continue;
      }
      if (!ok) {
        this.setState(d, 'failed');
        active -= 1;
        continue;
      }
      if (!this.pickSource(d)) {
        this.setState(d, 'waiting');
        active -= 1;
        continue;
      }
      this.emit(d.hash, this.statusOf(d));
      this.pump(d);
    }
  }

  private pickSource(d: Download): boolean {
    const links = this.link.getEstablishedLinks().filter((l) => !d.tried.has(l.linkId));
    const preferred = links.find((l) => l.peerIdHex.toLowerCase() === d.preferPeerHex);
    const pick = preferred ?? links[0];
    d.linkId = pick?.linkId ?? null;
    return d.linkId !== null;
  }

  private pump(d: Download): void {
    if (d.state !== 'downloading' || d.linkId === null) return;
    for (let i = 0; i < d.chunkCount && d.inFlight.size < FILE_WINDOW; i += 1) {
      if (d.done[i] || d.inFlight.has(i) || d.writing.has(i)) continue;
      const offset = i * FILE_CHUNK_BYTES;
      const length = Math.min(FILE_CHUNK_BYTES, d.size - offset);
      const linkId = d.linkId;
      const timer = this.setTimer(() => this.onLost(d, linkId, i), FILE_REQUEST_TIMEOUT_MS);
      d.inFlight.set(i, timer);
      void this.link
        .sendChannelMessage(
          linkId,
          LinkChannel.FILES,
          encodeFilesMessage({ op: 'get', hash: d.hash, offset, length })
        )
        .then((res) => {
          if (res.ok) return;
          this.logger.warn('file request not sent', {
            hash: d.hash.slice(0, 8),
            reason: res.reason,
          });
          this.onLost(d, linkId, i);
        });
    }
  }

  private clearInFlight(d: Download): void {
    for (const t of d.inFlight.values()) this.clearTimer(t);
    d.inFlight.clear();
  }

  /**
   * One chunk got no answer (timeout or send failure). A busy link loses a chunk now and then,
   * so it is asked again on the same link; only repeated losses move to another source.
   */
  private onLost(d: Download, linkId: string, i: number): void {
    if (d.state !== 'downloading' || d.linkId !== linkId || !d.inFlight.has(i)) return;
    this.clearTimer(d.inFlight.get(i));
    d.inFlight.delete(i);
    d.strikes += 1;
    this.logger.warn('file chunk lost', { hash: d.hash.slice(0, 8), strikes: d.strikes });
    if (d.strikes >= FILE_MAX_STRIKES) {
      this.switchSource(d, linkId);
      return;
    }
    this.setTimer(() => this.pump(d), RESEND_DELAY_MS);
  }

  /** The current source failed: try another link, or wait and try the linked ones again. */
  private switchSource(d: Download, failedLinkId: string): void {
    if (d.linkId !== failedLinkId || d.state !== 'downloading') return;
    d.tried.add(failedLinkId);
    d.strikes = 0;
    this.clearInFlight(d);
    if (this.pickSource(d)) {
      this.pump(d);
      return;
    }
    this.setState(d, 'waiting');
    this.armRetry(d);
    void this.schedule();
  }

  /** Every linked source was tried: ask them again later (a new link also restarts it). */
  private armRetry(d: Download): void {
    if (d.retryTimer !== null) return;
    d.retryTimer = this.setTimer(() => {
      d.retryTimer = null;
      if (d.state !== 'waiting' || this.downloads.get(d.hash) !== d) return;
      d.tried.clear();
      d.state = 'queued';
      void this.schedule();
    }, FILE_RETRY_MS);
  }

  private onLifecycle(e: LinkLifecycleEvent): void {
    if (e.type === 'closed') {
      for (const d of this.downloads.values()) {
        if (d.linkId === e.linkId) this.switchSource(d, e.linkId);
        d.tried.delete(e.linkId);
      }
      return;
    }
    // A new link: every waiting download may find its file there.
    for (const d of this.downloads.values()) {
      if (d.state === 'waiting') {
        if (d.retryTimer !== null) this.clearTimer(d.retryTimer);
        d.retryTimer = null;
        d.tried.clear();
        d.state = 'queued';
      }
    }
    void this.schedule();
  }

  private async onMessage(linkId: string, body: Uint8Array): Promise<void> {
    const m = decodeFilesMessage(body);
    if (m === null) return;
    if (m.op === 'get') {
      await this.serve(linkId, m.hash, m.offset, m.length);
      return;
    }
    const d = this.downloads.get(m.hash);
    if (!d || d.state !== 'downloading' || d.linkId !== linkId) return;
    if (m.op === 'missing') {
      this.switchSource(d, linkId);
      return;
    }
    await this.onData(d, linkId, m.offset, m.total, m.bytes);
  }

  private async serve(linkId: string, hash: string, offset: number, length: number) {
    const missing = () =>
      this.link.sendChannelMessage(
        linkId,
        LinkChannel.FILES,
        encodeFilesMessage({ op: 'missing', hash })
      );
    if (length === 0 || length > FILE_CHUNK_BYTES || offset % FILE_CHUNK_BYTES !== 0) {
      await missing();
      return;
    }
    const st = await this.store.stat(hash);
    if (st.state !== 'complete' || offset >= st.size) {
      await missing();
      return;
    }
    const bytes = await this.store.read(hash, offset, Math.min(length, st.size - offset));
    if (bytes === null) {
      await missing();
      return;
    }
    this.served += 1;
    const res = await this.link.sendChannelMessage(
      linkId,
      LinkChannel.FILES,
      encodeFilesMessage({ op: 'data', hash, offset, total: st.size, bytes })
    );
    // The asker times out and asks again; the reason helps tell a full queue from a dead link.
    if (!res.ok)
      this.logger.warn('file chunk not sent', { hash: hash.slice(0, 8), reason: res.reason });
  }

  private async onData(
    d: Download,
    linkId: string,
    offset: number,
    total: number,
    bytes: Uint8Array
  ): Promise<void> {
    const i = offset / FILE_CHUNK_BYTES;
    const expected = Math.min(FILE_CHUNK_BYTES, d.size - offset);
    if (
      total !== d.size ||
      !Number.isInteger(i) ||
      i >= d.chunkCount ||
      bytes.byteLength !== expected ||
      !d.inFlight.has(i)
    ) {
      // A size that disagrees with the signed reference: this source is wrong.
      if (total !== d.size) this.switchSource(d, linkId);
      return;
    }
    this.clearTimer(d.inFlight.get(i));
    d.inFlight.delete(i);
    d.strikes = 0;
    d.writing.add(i);
    const ok = await this.store.write(d.hash, offset, bytes);
    d.writing.delete(i);
    if (this.downloads.get(d.hash) !== d) return;
    if (!ok) {
      this.clearInFlight(d);
      this.setState(d, 'failed');
      void this.schedule();
      return;
    }
    if (!d.done[i]) {
      d.done[i] = true;
      d.doneCount += 1;
    }
    if (d.doneCount < d.chunkCount) {
      this.emit(d.hash, this.statusOf(d));
      this.pump(d);
      return;
    }
    const finished = await this.store.finish(d.hash);
    if (this.downloads.get(d.hash) !== d) return;
    if (finished) {
      this.downloads.delete(d.hash);
      this.markComplete(d.hash, d.size);
      void this.schedule();
      return;
    }
    // Wrong bytes: start over from another source.
    d.hashFailures += 1;
    this.logger.warn('file hash mismatch', { hash: d.hash.slice(0, 8), from: linkId });
    d.done.fill(false);
    d.doneCount = 0;
    d.tried.add(linkId);
    if (d.hashFailures >= MAX_HASH_FAILURES || !(await this.store.begin(d.hash, d.size))) {
      this.setState(d, 'failed');
      void this.schedule();
      return;
    }
    if (this.pickSource(d)) {
      this.emit(d.hash, this.statusOf(d));
      this.pump(d);
    } else {
      this.setState(d, 'waiting');
    }
  }
}
