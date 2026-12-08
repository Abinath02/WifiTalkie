import {
  ED25519_KEY_SIZE,
  SHA256_SIZE,
  asciiToBytes,
  concatBytes,
  constantTimeEqual,
  ed25519SignWithDomain,
  hashSha256,
  hkdfSha256,
  x25519GetPublicKey,
  x25519SharedSecret,
  type RandomSource,
} from '../crypto';
import {
  DEFAULT_SIGNATURE_VERIFIER,
  type AddCertResult,
  type MemberDirectory,
  type SignatureVerifier,
} from '../directory';
import { decodeCert, type Clock, type MemberCert } from '../identity';
import { createLogger, type Logger } from '../logger';
import { bytesToHex } from '../protocol';
import { SecureChannel } from './channel';
import {
  decodeSessionFrame,
  encodeHs1Body,
  encodeHs2BodyFromPrefix,
  encodeHs2UnsignedPrefix,
  encodeHs3BodyFromPrefix,
  encodeHs3UnsignedPrefix,
  wrapSessionFrame,
} from './frames';
import {
  HS_NONCE_SIZE,
  SESSION_DOMAIN_LABELS,
  SessionFrameType,
  type HandshakeAbortReason,
  type HandshakeEvent,
  type HandshakePhase,
  type HandshakeRole,
  type HandshakeStepResult,
  type SessionKeys,
} from './types';

const HS_R_DOMAIN_BYTES = asciiToBytes(SESSION_DOMAIN_LABELS.HS_R);
const HS_I_DOMAIN_BYTES = asciiToBytes(SESSION_DOMAIN_LABELS.HS_I);
const HS_KEYS_INFO_BYTES = asciiToBytes(SESSION_DOMAIN_LABELS.HS_KEYS);

export interface HandshakeOptions {
  role: HandshakeRole;
  ownSigningPrivateKey: Uint8Array;
  ownCertBytes: Uint8Array;
  directory: MemberDirectory;
  rng: RandomSource;
  clock?: Clock;
  /** Optional handshake deadline in Unix seconds (expired when `nowSec >= deadlineSec`). */
  deadlineSec?: number;
  /** Optional expected peerId (32 bytes, e.g. from peer discovery). */
  expectedPeerId?: Uint8Array;
  verifier?: SignatureVerifier;
  logger?: Logger;
}

function mapCertError(res: Extract<AddCertResult, { ok: false }>): HandshakeAbortReason {
  switch (res.reason) {
    case 'REVOKED':
      return 'REVOKED';
    case 'EXPIRED':
      return 'EXPIRED_CERT';
    case 'TEAM_ID_MISMATCH':
      return 'TEAM_MISMATCH';
    case 'STALE':
      return 'STALE_CERT';
    default:
      return 'BAD_CERT';
  }
}

/**
 * Pure, transport-agnostic SIGMA-style 3-message authenticated handshake (HS1 -> HS2 -> HS3).
 *
 * - Authenticates both peers via team-root-signed MemberCerts (ingested through MemberDirectory
 *   so previously verified certs hit the certHash cache and are never verified twice).
 * - Derives forward-secret directional AES-256-GCM keys (kI2R, kR2I) via ephemeral X25519 +
 *   HKDF-SHA256 bound to the full transcript digest H3.
 * - No sockets, no timers, no storage; never throws on untrusted frames.
 * - Zeroizes ephemeral private keys and shared secrets after use or on abort (best effort in JS).
 */
export class Handshake {
  public readonly role: HandshakeRole;

  private readonly ownSigningPriv: Uint8Array;
  private readonly ownCertBytes: Uint8Array;
  private readonly ownPeerId: Uint8Array;
  private readonly teamId: Uint8Array;
  private readonly directory: MemberDirectory;
  private readonly rng: RandomSource;
  private readonly clock: Clock;
  private readonly deadline: number | null;
  private readonly expectedPeerId: Uint8Array | null;
  private readonly verifier: SignatureVerifier;
  private readonly logger: Logger;

  private currentPhase: HandshakePhase = 'INIT';
  private lastAbortReason: HandshakeAbortReason | null = null;
  private verifiedPeerCert: MemberCert | null = null;
  private derivedKeys: SessionKeys | null = null;
  private establishedChannel: SecureChannel | null = null;

  // Ephemeral handshake state (zeroized as soon as consumed or aborted).
  private ephPriv: Uint8Array | null = null;
  private sharedSecret: Uint8Array | null = null;
  private hs1Body: Uint8Array | null = null;
  private hs2Body: Uint8Array | null = null;

  public constructor(options: HandshakeOptions) {
    if (options.ownSigningPrivateKey.byteLength !== ED25519_KEY_SIZE) {
      throw new RangeError(`ownSigningPrivateKey must be ${ED25519_KEY_SIZE} bytes`);
    }
    const decodedOwn = decodeCert(options.ownCertBytes);
    if (!decodedOwn.ok) {
      throw new RangeError(`ownCertBytes is structurally invalid: ${decodedOwn.reason}`);
    }
    if (options.expectedPeerId !== undefined && options.expectedPeerId.byteLength !== SHA256_SIZE) {
      throw new RangeError(`expectedPeerId must be ${SHA256_SIZE} bytes`);
    }

    this.role = options.role;
    this.ownSigningPriv = options.ownSigningPrivateKey.slice();
    this.ownCertBytes = options.ownCertBytes.slice();
    this.ownPeerId = decodedOwn.cert.peerId.slice();
    this.teamId = options.directory.teamId;
    this.directory = options.directory;
    this.rng = options.rng;
    this.clock = options.clock ?? { nowSec: () => 0 };
    this.deadline = options.deadlineSec ?? null;
    this.expectedPeerId = options.expectedPeerId ? options.expectedPeerId.slice() : null;
    this.verifier = options.verifier ?? DEFAULT_SIGNATURE_VERIFIER;
    this.logger = options.logger ?? createLogger('core/session');
  }

  public get phase(): HandshakePhase {
    return this.currentPhase;
  }

  public get abortReason(): HandshakeAbortReason | null {
    return this.lastAbortReason;
  }

  public get deadlineSec(): number | null {
    return this.deadline;
  }

  public get peerCert(): MemberCert | null {
    return this.verifiedPeerCert;
  }

  /**
   * Returns cloned copies of the derived 32-byte session keys once the handshake is COMPLETE
   * (allows handing off record-layer encryption to a native engine).
   */
  public get keys(): SessionKeys | null {
    if (this.derivedKeys === null) {
      return null;
    }
    return {
      kI2R: this.derivedKeys.kI2R.slice(),
      kR2I: this.derivedKeys.kR2I.slice(),
    };
  }

  public get channel(): SecureChannel | null {
    return this.establishedChannel;
  }

  public isExpired(nowSec?: number): boolean {
    if (this.deadline === null) {
      return false;
    }
    const t = nowSec ?? this.clock.nowSec();
    return t >= this.deadline;
  }

  private zeroizeEphemeral(): void {
    if (this.ephPriv !== null) {
      this.ephPriv.fill(0);
      this.ephPriv = null;
    }
    if (this.sharedSecret !== null) {
      this.sharedSecret.fill(0);
      this.sharedSecret = null;
    }
    this.hs1Body = null;
    this.hs2Body = null;
  }

  private abort(reason: HandshakeAbortReason, detail?: string): HandshakeStepResult {
    this.zeroizeEphemeral();
    this.currentPhase = 'ABORTED';
    this.lastAbortReason = reason;
    const evt: HandshakeEvent =
      detail !== undefined ? { type: 'ABORTED', reason, detail } : { type: 'ABORTED', reason };
    this.logger.warn('Session handshake aborted', {
      role: this.role,
      reason,
      ...(detail !== undefined ? { detail } : {}),
    });
    return { out: [], events: [evt], done: false };
  }

  private deriveAndComplete(
    shared: Uint8Array,
    h3: Uint8Array,
    peerCert: MemberCert,
    outFrames: Uint8Array[]
  ): HandshakeStepResult {
    const keyMaterial = hkdfSha256(shared, h3, HS_KEYS_INFO_BYTES, 64);
    const kI2R = keyMaterial.slice(0, 32);
    const kR2I = keyMaterial.slice(32, 64);
    keyMaterial.fill(0);

    const sessionKeys: SessionKeys = { kI2R, kR2I };
    this.derivedKeys = sessionKeys;
    this.verifiedPeerCert = peerCert;
    this.establishedChannel = SecureChannel.fromSessionKeys(this.role, sessionKeys, this.logger);
    this.zeroizeEphemeral();
    this.currentPhase = 'COMPLETE';

    this.logger.info('Session handshake completed', {
      role: this.role,
      peerIdPrefix: bytesToHex(peerCert.peerId).slice(0, 16),
    });

    return {
      out: outFrames,
      events: [{ type: 'COMPLETE', peerCert }],
      done: true,
    };
  }

  private verifyPeerCert(
    certBytes: Uint8Array
  ): { ok: true; cert: MemberCert } | { ok: false; reason: HandshakeAbortReason } {
    const addRes = this.directory.addCert(certBytes, this.clock.nowSec());
    if (!addRes.ok) {
      return { ok: false, reason: mapCertError(addRes) };
    }
    const cert = addRes.cert;
    if (constantTimeEqual(cert.peerId, this.ownPeerId)) {
      return { ok: false, reason: 'SELF_CONNECTION' };
    }
    if (this.expectedPeerId !== null && !constantTimeEqual(cert.peerId, this.expectedPeerId)) {
      return { ok: false, reason: 'PEER_MISMATCH' };
    }
    return { ok: true, cert };
  }

  /**
   * Starts the handshake:
   * - Initiator generates ephemeral X25519 key + 32-byte nonce and emits `[HS1]`.
   * - Responder transitions to `AWAIT_HS1` and emits `[]`.
   */
  public start(): HandshakeStepResult {
    if (this.currentPhase !== 'INIT') {
      return this.abort('BAD_STATE', `start() called in phase ${this.currentPhase}`);
    }
    if (this.isExpired()) {
      return this.abort('TIMED_OUT');
    }

    if (this.role === 'responder') {
      this.currentPhase = 'AWAIT_HS1';
      return { out: [], events: [], done: false };
    }

    // Initiator: RNG consumption order is (1) 32-byte ephPrivI, (2) 32-byte nonceI.
    const ephPrivI = this.rng.bytes(32);
    const nonceI = this.rng.bytes(HS_NONCE_SIZE);
    const ephPubI = x25519GetPublicKey(ephPrivI);

    const hs1Body = encodeHs1Body(this.teamId, ephPubI, nonceI);
    const hs1Frame = wrapSessionFrame(SessionFrameType.HS1, hs1Body);

    this.ephPriv = ephPrivI;
    this.hs1Body = hs1Body;
    this.currentPhase = 'AWAIT_HS2';

    return { out: [hs1Frame], events: [], done: false };
  }

  /**
   * Processes one incoming handshake wire frame (`HS1`, `HS2`, or `HS3`).
   * Never throws on untrusted input.
   */
  public receive(frameBytes: Uint8Array): HandshakeStepResult {
    if (this.currentPhase === 'ABORTED') {
      return { out: [], events: [], done: false };
    }
    if (this.currentPhase === 'COMPLETE') {
      return { out: [], events: [], done: true };
    }
    if (this.isExpired()) {
      return this.abort('TIMED_OUT');
    }
    if (this.currentPhase === 'INIT') {
      // Allow responder to receive HS1 directly without requiring explicit start().
      if (this.role === 'responder') {
        this.currentPhase = 'AWAIT_HS1';
      } else {
        return this.abort('BAD_STATE', 'Initiator received frame before start()');
      }
    }

    const decoded = decodeSessionFrame(frameBytes);
    if (!decoded.ok) {
      return this.abort('BAD_FRAME', decoded.reason);
    }
    const frame = decoded.frame;

    // Responder: AWAIT_HS1 -> handle HS1, emit HS2 -> AWAIT_HS3
    if (this.currentPhase === 'AWAIT_HS1') {
      if (frame.type !== SessionFrameType.HS1) {
        return this.abort('UNEXPECTED_FRAME', `Expected HS1, got type ${frame.type}`);
      }
      const hs1 = frame.body;
      // Check teamId BEFORE any X25519 / Ed25519 work.
      if (!constantTimeEqual(hs1.teamId, this.teamId)) {
        return this.abort('TEAM_MISMATCH');
      }

      // Responder RNG consumption order: (1) 32-byte ephPrivR, (2) 32-byte nonceR.
      const ephPrivR = this.rng.bytes(32);
      const nonceR = this.rng.bytes(HS_NONCE_SIZE);
      const shared = x25519SharedSecret(ephPrivR, hs1.ephPubI);
      if (shared === null) {
        ephPrivR.fill(0);
        return this.abort('LOW_ORDER_KEY');
      }

      const ephPubR = x25519GetPublicKey(ephPrivR);
      ephPrivR.fill(0);

      const hs2Prefix = encodeHs2UnsignedPrefix(ephPubR, nonceR, this.ownCertBytes);
      const h2 = hashSha256(concatBytes(hs1.rawBody, hs2Prefix));
      const sigR = ed25519SignWithDomain(this.ownSigningPriv, SESSION_DOMAIN_LABELS.HS_R, h2);
      const hs2Body = encodeHs2BodyFromPrefix(hs2Prefix, sigR);
      const hs2Frame = wrapSessionFrame(SessionFrameType.HS2, hs2Body);

      this.sharedSecret = shared;
      this.hs1Body = hs1.rawBody;
      this.hs2Body = hs2Body;
      this.currentPhase = 'AWAIT_HS3';

      return { out: [hs2Frame], events: [], done: false };
    }

    // Initiator: AWAIT_HS2 -> handle HS2, emit HS3, derive keys -> COMPLETE
    if (this.currentPhase === 'AWAIT_HS2') {
      if (frame.type !== SessionFrameType.HS2) {
        return this.abort('UNEXPECTED_FRAME', `Expected HS2, got type ${frame.type}`);
      }
      const hs2 = frame.body;
      const peerCheck = this.verifyPeerCert(hs2.certR);
      if (!peerCheck.ok) {
        return this.abort(peerCheck.reason);
      }

      const h2 = hashSha256(concatBytes(this.hs1Body!, hs2.unsignedPrefix));
      const sigInput = concatBytes(HS_R_DOMAIN_BYTES, h2);
      const sigOk = this.verifier.verify(hs2.sigR, sigInput, peerCheck.cert.signingPub);
      if (!sigOk) {
        return this.abort('BAD_SIGNATURE');
      }

      const shared = x25519SharedSecret(this.ephPriv!, hs2.ephPubR);
      if (shared === null) {
        return this.abort('LOW_ORDER_KEY');
      }
      this.sharedSecret = shared;

      const hs3Prefix = encodeHs3UnsignedPrefix(this.ownCertBytes);
      const h3 = hashSha256(concatBytes(this.hs1Body!, hs2.rawBody, hs3Prefix));
      const sigI = ed25519SignWithDomain(this.ownSigningPriv, SESSION_DOMAIN_LABELS.HS_I, h3);
      const hs3Body = encodeHs3BodyFromPrefix(hs3Prefix, sigI);
      const hs3Frame = wrapSessionFrame(SessionFrameType.HS3, hs3Body);

      return this.deriveAndComplete(shared, h3, peerCheck.cert, [hs3Frame]);
    }

    // Responder: AWAIT_HS3 -> handle HS3, derive keys -> COMPLETE
    if (this.currentPhase === 'AWAIT_HS3') {
      if (frame.type !== SessionFrameType.HS3) {
        return this.abort('UNEXPECTED_FRAME', `Expected HS3, got type ${frame.type}`);
      }
      const hs3 = frame.body;
      const peerCheck = this.verifyPeerCert(hs3.certI);
      if (!peerCheck.ok) {
        return this.abort(peerCheck.reason);
      }

      const h3 = hashSha256(concatBytes(this.hs1Body!, this.hs2Body!, hs3.unsignedPrefix));
      const sigInput = concatBytes(HS_I_DOMAIN_BYTES, h3);
      const sigOk = this.verifier.verify(hs3.sigI, sigInput, peerCheck.cert.signingPub);
      if (!sigOk) {
        return this.abort('BAD_SIGNATURE');
      }

      return this.deriveAndComplete(this.sharedSecret!, h3, peerCheck.cert, []);
    }

    return this.abort('BAD_STATE');
  }
}
