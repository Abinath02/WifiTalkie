import { parseFileText, type FileRef } from '../core/files';
import { bytesToHex, hexToBytes } from '../core/protocol';
import type { BlobStoreLike, FileState } from './fileTransfer';
import { AUTO_DOWNLOAD_MAX_BYTES } from './fileTransfer';

/** Messages the file watcher needs (a subset of PublicTimelineMessage). */
export interface FileMessageLike {
  authorPeerId: string;
  isSelf: boolean;
  text: string;
  /** Unix seconds. */
  claimedAt: number;
}

export interface FileWatcherDeps {
  roomIds: () => Promise<number[]>;
  latest: (roomId: number) => Promise<FileMessageLike[]>;
  ensure: (ref: FileRef, authorPeerHex: string | null) => Promise<FileState>;
  /** False for messages whose files wait for a tap (ADR-068). */
  mayFetch: (claimedAtSec: number) => Promise<boolean>;
}

/**
 * Auto-download (ADR-044): looks at the newest messages of every held channel and fetches
 * files up to AUTO_DOWNLOAD_MAX_BYTES. Bigger files wait for a tap. Refreshes are coalesced.
 */
export class FileWatcher {
  private readonly deps: FileWatcherDeps;
  private running = false;
  private again = false;

  public constructor(deps: FileWatcherDeps) {
    this.deps = deps;
  }

  public async refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.scan();
      } while (this.again);
    } finally {
      this.running = false;
    }
  }

  private async scan(): Promise<void> {
    const seen = new Set<string>();
    for (const roomId of await this.deps.roomIds()) {
      for (const m of await this.deps.latest(roomId)) {
        const parsed = parseFileText(m.text);
        if (parsed === null || seen.has(parsed.ref.hash)) continue;
        if (!m.isSelf && parsed.ref.size > AUTO_DOWNLOAD_MAX_BYTES) continue;
        if (!(await this.deps.mayFetch(m.claimedAt))) continue;
        seen.add(parsed.ref.hash);
        await this.deps.ensure(parsed.ref, m.isSelf ? null : m.authorPeerId);
      }
    }
  }
}

/** Native store calls as BlobStoreLike (hex across the bridge, bytes in JS). */
export interface NativeBlobCalls {
  stat(hash: string): Promise<{ state: 'complete' | 'partial' | 'missing'; size: number }>;
  read(hash: string, offset: number, length: number): Promise<string | null>;
  begin(hash: string, size: number): Promise<boolean>;
  write(hash: string, offset: number, hex: string): Promise<boolean>;
  finish(hash: string): Promise<boolean>;
}

export function blobStoreFromNative(n: NativeBlobCalls): BlobStoreLike {
  return {
    stat: (hash) => n.stat(hash),
    read: async (hash, offset, length) => {
      const hex = await n.read(hash, offset, length);
      return hex === null ? null : hexToBytes(hex);
    },
    begin: (hash, size) => n.begin(hash, size),
    write: (hash, offset, bytes) => n.write(hash, offset, bytesToHex(bytes)),
    finish: (hash) => n.finish(hash),
  };
}
