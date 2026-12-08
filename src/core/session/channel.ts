import {
  AES_256_KEY_SIZE,
  AES_GCM_NONCE_SIZE,
  aes256GcmOpen,
  aes256GcmSeal,
  concatBytes,
} from '../crypto';
import { createLogger, type Logger } from '../logger';
import { buildSessionHeader, decodeSessionFrame, encodeRecordFrame } from './frames';
import {
  MAX_RECORD_CHUNK,
  MAX_SESSION_MESSAGE_SIZE,
  RECORD_COUNTER_LIMIT,
  RECORD_FLAG_FINAL,
  RECORD_FLAG_MORE,
  RECORD_FLAG_SIZE,
  RECORD_TAG_SIZE,
  SessionFrameType,
  type ChannelErrorReason,
  type HandshakeRole,
  type OpenResult,
  type SealResult,
  type SessionKeys,
} from './types';

export interface SecureChannelOptions {
  sendKey: Uint8Array;
  recvKey: Uint8Array;
  /** Initial send counter (default 0; exposed for testing counter limit without 4B iterations). */
  initialSendCounter?: number;
  /** Initial receive counter (default 0; exposed for testing counter limit). */
  initialRecvCounter?: number;
  logger?: Logger;
}

/**
 * Builds the 12-byte AES-256-GCM record nonce:
 * 4 zero bytes || u64_be(counter) (with counter < 2^32, top 4 bytes of u64 are 0).
 */
export function buildRecordNonce(counter: number): Uint8Array {
  if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) {
    throw new RangeError(`Record counter out of u32 range: ${counter}`);
  }
  const nonce = new Uint8Array(AES_GCM_NONCE_SIZE);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  // bytes 0..3 = 0 (4 zero bytes), bytes 4..7 = 0 (high 32 bits of u64 BE)
  view.setUint32(8, counter >>> 0, false);
  return nonce;
}

/**
 * Ordered, authenticated, encrypted record layer (AES-256-GCM) with message fragmentation
 * up to 65,536 bytes (1..4 records of up to 16,384-byte chunks).
 *
 * Fail-closed: any decryption, framing, ordering, flag, reassembly, or counter-limit error
 * immediately closes the channel, zeroizes session keys (best-effort in JS), clears the
 * reassembly buffer, and rejects all subsequent calls with `CHANNEL_CLOSED`.
 */
export class SecureChannel {
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly logger: Logger;

  private nextSendCounter: number;
  private nextRecvCounter: number;
  private closed = false;
  private reassemblyParts: Uint8Array[] = [];
  private reassemblyBytes = 0;

  public constructor(options: SecureChannelOptions) {
    if (options.sendKey.byteLength !== AES_256_KEY_SIZE) {
      throw new RangeError(`sendKey must be ${AES_256_KEY_SIZE} bytes`);
    }
    if (options.recvKey.byteLength !== AES_256_KEY_SIZE) {
      throw new RangeError(`recvKey must be ${AES_256_KEY_SIZE} bytes`);
    }
    const initSend = options.initialSendCounter ?? 0;
    const initRecv = options.initialRecvCounter ?? 0;
    if (!Number.isInteger(initSend) || initSend < 0 || initSend > 0xffffffff) {
      throw new RangeError(`Invalid initialSendCounter: ${initSend}`);
    }
    if (!Number.isInteger(initRecv) || initRecv < 0 || initRecv > 0xffffffff) {
      throw new RangeError(`Invalid initialRecvCounter: ${initRecv}`);
    }

    this.sendKey = options.sendKey.slice();
    this.recvKey = options.recvKey.slice();
    this.nextSendCounter = initSend;
    this.nextRecvCounter = initRecv;
    this.logger = options.logger ?? createLogger('core/session');
  }

  public static fromSessionKeys(
    role: HandshakeRole,
    keys: SessionKeys,
    logger?: Logger
  ): SecureChannel {
    return new SecureChannel({
      sendKey: role === 'initiator' ? keys.kI2R : keys.kR2I,
      recvKey: role === 'initiator' ? keys.kR2I : keys.kI2R,
      logger,
    });
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public get sendCounter(): number {
    return this.nextSendCounter;
  }

  public get recvCounter(): number {
    return this.nextRecvCounter;
  }

  /**
   * Closes the channel, clears reassembly buffers, and zeroizes session keys (best effort in JS).
   */
  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.sendKey.fill(0);
    this.recvKey.fill(0);
    this.reassemblyParts = [];
    this.reassemblyBytes = 0;
  }

  private failFatal(reason: ChannelErrorReason): { ok: false; reason: ChannelErrorReason } {
    this.logger.warn('SecureChannel fatal error; closing channel', { reason });
    this.close();
    return { ok: false, reason };
  }

  /**
   * Fragments and encrypts an application message (0..65,536 bytes) into 1..4 RECORD frames.
   * Rejects messages > 65,536 bytes without closing the channel; closes on counter limit.
   */
  public seal(message: Uint8Array): SealResult {
    if (this.closed) {
      return { ok: false, reason: 'CHANNEL_CLOSED' };
    }
    if (message.byteLength > MAX_SESSION_MESSAGE_SIZE) {
      return { ok: false, reason: 'MESSAGE_TOO_LARGE' };
    }

    const fragmentCount =
      message.byteLength === 0 ? 1 : Math.ceil(message.byteLength / MAX_RECORD_CHUNK);
    if (
      this.nextSendCounter >= RECORD_COUNTER_LIMIT ||
      this.nextSendCounter + fragmentCount > RECORD_COUNTER_LIMIT
    ) {
      return this.failFatal('COUNTER_LIMIT');
    }

    const frames: Uint8Array[] = new Array(fragmentCount);
    let offset = 0;

    for (let i = 0; i < fragmentCount; i += 1) {
      const isFinal = i === fragmentCount - 1;
      const chunkEnd = isFinal ? message.byteLength : offset + MAX_RECORD_CHUNK;
      const chunkLen = chunkEnd - offset;

      const plaintext = new Uint8Array(RECORD_FLAG_SIZE + chunkLen);
      plaintext[0] = isFinal ? RECORD_FLAG_FINAL : RECORD_FLAG_MORE;
      if (chunkLen > 0) {
        plaintext.set(message.subarray(offset, chunkEnd), RECORD_FLAG_SIZE);
      }

      const bodyLen = plaintext.byteLength + RECORD_TAG_SIZE;
      const header = buildSessionHeader(SessionFrameType.RECORD, bodyLen);
      const nonce = buildRecordNonce(this.nextSendCounter);
      const ciphertextWithTag = aes256GcmSeal(this.sendKey, nonce, plaintext, header);

      frames[i] = encodeRecordFrame(ciphertextWithTag);
      this.nextSendCounter += 1;
      offset = chunkEnd;
    }

    return { ok: true, frames };
  }

  /**
   * Decrypts and reassembles one incoming RECORD frame. Never throws.
   * Returns `{ ok: true, message: null }` for intermediate fragments, `{ ok: true, message }`
   * when the final fragment completes the message, or closes fatally on any error.
   */
  public open(frame: Uint8Array): OpenResult {
    if (this.closed) {
      return { ok: false, reason: 'CHANNEL_CLOSED' };
    }
    if (this.nextRecvCounter >= RECORD_COUNTER_LIMIT) {
      return this.failFatal('COUNTER_LIMIT');
    }

    const decoded = decodeSessionFrame(frame);
    if (!decoded.ok || decoded.frame.type !== SessionFrameType.RECORD) {
      return this.failFatal('BAD_FRAME');
    }

    const { header, ciphertextWithTag } = decoded.frame.body;
    const nonce = buildRecordNonce(this.nextRecvCounter);
    const plaintext = aes256GcmOpen(this.recvKey, nonce, ciphertextWithTag, header);
    if (plaintext === null) {
      return this.failFatal('DECRYPT_FAILED');
    }

    this.nextRecvCounter += 1;

    if (plaintext.byteLength < RECORD_FLAG_SIZE) {
      return this.failFatal('BAD_FRAME');
    }
    const flag = plaintext[0];
    if (flag !== RECORD_FLAG_FINAL && flag !== RECORD_FLAG_MORE) {
      return this.failFatal('BAD_FLAG');
    }

    const chunk = plaintext.subarray(RECORD_FLAG_SIZE);
    if (chunk.byteLength > MAX_RECORD_CHUNK) {
      return this.failFatal('BAD_FRAME');
    }

    if (flag === RECORD_FLAG_MORE) {
      if (chunk.byteLength === 0) {
        return this.failFatal('BAD_FLAG');
      }
      if (this.reassemblyBytes + chunk.byteLength > MAX_SESSION_MESSAGE_SIZE) {
        return this.failFatal('REASSEMBLY_OVERFLOW');
      }
      this.reassemblyParts.push(chunk.slice());
      this.reassemblyBytes += chunk.byteLength;
      return { ok: true, message: null };
    }

    // flag === RECORD_FLAG_FINAL
    if (this.reassemblyParts.length > 0 && chunk.byteLength === 0) {
      return this.failFatal('BAD_FLAG');
    }
    if (this.reassemblyBytes + chunk.byteLength > MAX_SESSION_MESSAGE_SIZE) {
      return this.failFatal('REASSEMBLY_OVERFLOW');
    }

    if (this.reassemblyParts.length === 0) {
      return { ok: true, message: chunk.slice() };
    }

    this.reassemblyParts.push(chunk.slice());
    const full = concatBytes(...this.reassemblyParts);
    this.reassemblyParts = [];
    this.reassemblyBytes = 0;
    return { ok: true, message: full };
  }
}
