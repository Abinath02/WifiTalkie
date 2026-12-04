import { ED25519_KEY_SIZE, SHA256_SIZE, constantTimeEqual } from '../crypto';
import { derivePeerId } from '../identity';
import { bytesToHex } from '../protocol';
import { ZERO_HASH, createSignedEntry } from './entry';
import type { EntryKindValue, LogEntry, LogStore } from './types';

export interface LogWriterIdentity {
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  peerId: Uint8Array;
}

/**
 * Serialized local log appender.
 * Uses a per-stream async mutex so concurrent `appendLocal` calls produce
 * strictly sequential `seq = 1, 2, 3, ...` with no gaps and a valid hash chain.
 */
export class LogWriter {
  private readonly store: LogStore;
  private readonly signingPrivateKey: Uint8Array;
  private readonly authorPeerId: Uint8Array;
  private readonly authorHex: string;
  private readonly streamLocks = new Map<string, Promise<void>>();

  public constructor(store: LogStore, identity: LogWriterIdentity) {
    if (identity.signingPrivateKey.byteLength !== ED25519_KEY_SIZE) {
      throw new RangeError(`signingPrivateKey must be ${ED25519_KEY_SIZE} bytes`);
    }
    if (identity.peerId.byteLength !== SHA256_SIZE) {
      throw new RangeError(`peerId must be ${SHA256_SIZE} bytes`);
    }
    if (!constantTimeEqual(derivePeerId(identity.signingPublicKey), identity.peerId)) {
      throw new RangeError('identity.peerId does not match SHA-256(signingPublicKey)');
    }
    this.store = store;
    this.signingPrivateKey = identity.signingPrivateKey.slice();
    this.authorPeerId = identity.peerId.slice();
    this.authorHex = bytesToHex(this.authorPeerId);
  }

  private async withStreamLock<T>(roomId: number, fn: () => Promise<T>): Promise<T> {
    const key = `${roomId}:${this.authorHex}`;
    const prev = this.streamLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.streamLocks.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.streamLocks.get(key) === tail) {
        this.streamLocks.delete(key);
      }
    }
  }

  /**
   * Appends a signed entry to the local author's stream for `roomId`.
   * Serialized per `(roomId, authorPeerId)` via an async mutex.
   */
  public async appendLocal(
    roomId: number,
    kind: EntryKindValue,
    payload: string | Uint8Array,
    nowSec: number
  ): Promise<LogEntry> {
    return this.withStreamLock(roomId, async () => {
      const head = await this.store.getHead(roomId, this.authorPeerId);
      let nextSeq = 1;
      let prevHash: Uint8Array = ZERO_HASH;

      if (head !== null && head.maxSeq > 0) {
        const lastEntry = await this.store.getEntry(roomId, this.authorPeerId, head.maxSeq);
        if (lastEntry === null) {
          throw new Error(`Store head maxSeq=${head.maxSeq} missing entry`);
        }
        nextSeq = head.maxSeq + 1;
        prevHash = lastEntry.entryHash;
      }

      const entry = createSignedEntry(
        {
          kind,
          roomId,
          authorPeerId: this.authorPeerId,
          seq: nextSeq,
          prevHash,
          claimedAt: nowSec,
          payload,
        },
        this.signingPrivateKey
      );

      const res = await this.store.putEntries([entry]);
      if (!res.ok) {
        throw new Error(`Unexpected conflict appending local entry seq=${nextSeq}`);
      }
      return entry;
    });
  }
}
