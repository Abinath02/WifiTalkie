import type { SyncEvent, SyncSession } from '../sync';
import type { SecureChannel } from './channel';
import type { ChannelErrorReason } from './types';

export type EncryptedSyncStartResult =
  { ok: true; out: Uint8Array[] } | { ok: false; reason: ChannelErrorReason };

export type EncryptedSyncReceiveResult =
  { ok: true; out: Uint8Array[]; events: SyncEvent[] } | { ok: false; reason: ChannelErrorReason };

/**
 * Pure adapter that runs a `SyncSession` over a `SecureChannel` in memory:
 * - Outgoing `SyncSession` frames (up to 65,536 B) are sealed into 1..4 `RECORD` frames.
 * - Incoming `RECORD` frames are opened/reassembled; once a complete message arrives,
 *   it is fed into `SyncSession.receive(message)` and any response frames are sealed.
 */
export class EncryptedSyncAdapter {
  public readonly syncSession: SyncSession;
  public readonly channel: SecureChannel;

  public constructor(syncSession: SyncSession, channel: SecureChannel) {
    this.syncSession = syncSession;
    this.channel = channel;
  }

  private sealMany(messages: readonly Uint8Array[]): EncryptedSyncStartResult {
    const out: Uint8Array[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const sealed = this.channel.seal(messages[i]);
      if (!sealed.ok) {
        return sealed;
      }
      for (let j = 0; j < sealed.frames.length; j += 1) {
        out.push(sealed.frames[j]);
      }
    }
    return { ok: true, out };
  }

  public async start(): Promise<EncryptedSyncStartResult> {
    const syncOut = await this.syncSession.start();
    return this.sealMany(syncOut);
  }

  public async receive(recordFrame: Uint8Array): Promise<EncryptedSyncReceiveResult> {
    const opened = this.channel.open(recordFrame);
    if (!opened.ok) {
      return opened;
    }
    if (opened.message === null) {
      return { ok: true, out: [], events: [] };
    }
    const syncRes = await this.syncSession.receive(opened.message);
    const sealed = this.sealMany(syncRes.out);
    if (!sealed.ok) {
      return sealed;
    }
    return {
      ok: true,
      out: sealed.out,
      events: syncRes.events,
    };
  }
}
