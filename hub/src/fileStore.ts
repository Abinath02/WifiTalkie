/**
 * The hub's photos and files (ADR-069): the Node twin of the phones' BlobStore (ADR-044, ADR-068).
 * A complete file is named by the SHA-256 of its bytes; a download in progress is `<hash>.part`
 * and becomes `<hash>` only if its content hashes to that name. Names are checked, so a request
 * never reaches a path outside the folder.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { FILE_MAX_BYTES, isBlobHash } from '../../src/core/files';
import type { BlobStoreLike } from '../../src/services/fileTransfer';
import type { StoredFile } from '../../src/services/storage';

const PART = '.part';

export class FileStore implements BlobStoreLike {
  private readonly dir: string;

  public constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) if (/^in-.*\.tmp$/.test(name)) this.drop(name);
  }

  private size(name: string): number | null {
    const st = statSync(join(this.dir, name), { throwIfNoEntry: false });
    return st?.isFile() ? st.size : null;
  }

  private drop(name: string): boolean {
    try {
      rmSync(join(this.dir, name));
      return true;
    } catch {
      return false;
    }
  }

  public async stat(hash: string) {
    const none = { state: 'missing' as const, size: 0 };
    if (!isBlobHash(hash)) return none;
    const done = this.size(hash);
    if (done !== null) return { state: 'complete' as const, size: done };
    const part = this.size(hash + PART);
    return part === null ? none : { state: 'partial' as const, size: part };
  }

  public async read(hash: string, offset: number, length: number): Promise<Uint8Array | null> {
    const total = isBlobHash(hash) ? this.size(hash) : null;
    if (total === null || offset < 0 || length <= 0 || offset >= total) return null;
    const out = new Uint8Array(Math.min(length, total - offset));
    const fd = openSync(join(this.dir, hash), 'r');
    try {
      return readSync(fd, out, 0, out.length, offset) === out.length ? out : null;
    } finally {
      closeSync(fd);
    }
  }

  /** A whole file; null when it is not here. */
  public readAll(hash: string): Buffer | null {
    if (!isBlobHash(hash) || this.size(hash) === null) return null;
    return readFileSync(join(this.dir, hash));
  }

  public async begin(hash: string, size: number): Promise<boolean> {
    if (!isBlobHash(hash) || size <= 0 || size > FILE_MAX_BYTES) return false;
    if (this.size(hash) !== null) return true;
    const part = join(this.dir, hash + PART);
    if (this.size(hash + PART) === null) writeFileSync(part, '', { mode: 0o600 });
    truncateSync(part, size);
    return true;
  }

  public async write(hash: string, offset: number, bytes: Uint8Array): Promise<boolean> {
    const total = isBlobHash(hash) ? this.size(hash + PART) : null;
    if (total === null || offset < 0 || offset + bytes.length > total) return false;
    const fd = openSync(join(this.dir, hash + PART), 'r+');
    try {
      return writeSync(fd, bytes, 0, bytes.length, offset) === bytes.length;
    } finally {
      closeSync(fd);
    }
  }

  public async finish(hash: string): Promise<boolean> {
    if (!isBlobHash(hash)) return false;
    if (this.size(hash) !== null) {
      this.drop(hash + PART);
      return true;
    }
    if (this.size(hash + PART) === null) return false;
    const actual = sha256Hex(readFileSync(join(this.dir, hash + PART)));
    if (actual !== hash) {
      this.drop(hash + PART);
      return false;
    }
    renameSync(join(this.dir, hash + PART), join(this.dir, hash));
    return true;
  }

  /** Stores bytes (up to the size limit); null when empty or too big. */
  public put(bytes: Uint8Array): { hash: string; size: number } | null {
    if (bytes.length === 0 || bytes.length > FILE_MAX_BYTES) return null;
    const hash = sha256Hex(bytes);
    const path = join(this.dir, hash);
    if (this.size(hash) !== null) {
      // Sent again: it counts as new, so that a clean-up does not take it at once.
      const now = new Date();
      utimesSync(path, now, now);
    } else {
      const tmp = join(this.dir, `in-${hash}.tmp`);
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, path);
    }
    return { hash, size: bytes.length };
  }

  public async list(): Promise<StoredFile[]> {
    const out: StoredFile[] = [];
    for (const name of readdirSync(this.dir)) {
      const complete = !name.endsWith(PART);
      const hash = complete ? name : name.slice(0, -PART.length);
      const st = statSync(join(this.dir, name), { throwIfNoEntry: false });
      if (!isBlobHash(hash) || !st?.isFile()) continue;
      out.push({ hash, size: st.size, atMs: st.mtimeMs, complete });
    }
    return out;
  }

  public async remove(hash: string): Promise<boolean> {
    if (!isBlobHash(hash)) return false;
    const part = this.drop(hash + PART);
    return this.drop(hash) || part;
  }

  public async clear(): Promise<number> {
    let n = 0;
    for (const hash of new Set((await this.list()).map((f) => f.hash)))
      if (await this.remove(hash)) n += 1;
    return n;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
