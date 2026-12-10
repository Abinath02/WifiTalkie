import envelopeRandomVectors from '../../spec/vectors/envelope_random.json';
import cryptoVectors from '../../spec/vectors/crypto.json';
import { hashSha256 } from '../core/crypto';
import { generateDeviceIdentity, teamRootFromSeed } from '../core/identity';
import { bytesToHex, hexToBytes } from '../core/protocol';
import { setEngineLocalIdentity, setEngineRoomKey, startEngine, stopEngine } from './engine';
import { expoRandomSource } from './random';

export interface DevPublicIdentitySummary {
  peerIdHex: string;
  shortIdHex: string;
  teamIdHex: string;
}

export interface DevRoomKeyInstallSummary {
  ok: boolean;
  reason?: string;
  label: string;
  fingerprintHex: string;
  roomId: number;
  keyEpoch: number;
}

function fingerprint4BytesHex(keyBytes: Uint8Array): string {
  const digest = hashSha256(keyBytes);
  return bytesToHex(digest.slice(0, 4));
}

/**
 * Generates an ephemeral DEV device + team root identity using src/core/identity and pushes
 * ONLY public IDs (peerId, shortId, teamId) to native EngineCore. Private keys are discarded.
 */
export async function setupDevEngineIdentity(): Promise<
  { ok: true; identity: DevPublicIdentitySummary } | { ok: false; reason: string }
> {
  if (!__DEV__) {
    return { ok: false, reason: 'DEV_ONLY' };
  }
  const device = generateDeviceIdentity(expoRandomSource);
  const rootSeed = expoRandomSource.bytes(32);
  const root = teamRootFromSeed(rootSeed);
  rootSeed.fill(0);
  const peerIdHex = bytesToHex(device.peerId);
  const shortIdHex = bytesToHex(device.senderShortId);
  const teamIdHex = bytesToHex(root.teamId);

  // Zero ephemeral private keys immediately
  device.signingPrivateKey.fill(0);
  device.agreementPrivateKey.fill(0);
  root.privateKey.fill(0);

  const res = await setEngineLocalIdentity({
    peerIdHex,
    shortIdHex,
    teamIdHex,
    defaultPriority: 0,
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason };
  }
  return { ok: true, identity: { peerIdHex, shortIdHex, teamIdHex } };
}

/**
 * Generates a fresh 32-byte random DEV room key, installs it in native volatile memory,
 * and returns ONLY a 4-byte SHA-256 fingerprint for UI display (raw key never stored or logged).
 */
export async function installRandomDevRoomKey(
  roomId: number = 1,
  keyEpoch: number = 0
): Promise<DevRoomKeyInstallSummary> {
  if (!__DEV__) {
    return {
      ok: false,
      reason: 'DEV_ONLY',
      label: 'disabled',
      fingerprintHex: '',
      roomId,
      keyEpoch,
    };
  }
  const keyBytes = expoRandomSource.bytes(32);
  const fingerprintHex = fingerprint4BytesHex(keyBytes);
  const keyHex = bytesToHex(keyBytes);
  keyBytes.fill(0);

  const res = await setEngineRoomKey({ roomId, keyEpoch, keyHex });
  return {
    ok: res.ok,
    reason: res.ok ? undefined : res.reason,
    label: `random r=${roomId} e=${keyEpoch}`,
    fingerprintHex,
    roomId,
    keyEpoch,
  };
}

/**
 * Installs the room keys for the first `count` sealed vectors in spec/vectors/envelope_random.json
 * (plus crypto.json packetAead) directly into native EngineCore for PC udp-inject.mjs testing.
 * Raw key hex never enters Zustand state or logs.
 */
export async function installDevVectorRoomKeys(count: number = 20): Promise<{
  ok: boolean;
  loadedCount: number;
  fingerprintHex: string;
  reason?: string;
}> {
  if (!__DEV__) {
    return { ok: false, loadedCount: 0, fingerprintHex: '', reason: 'DEV_ONLY' };
  }
  const sealed = envelopeRandomVectors.sealed.slice(0, count);
  let loaded = 0;
  let firstFingerprint = '';

  const pa = cryptoVectors.packetAead;
  const paRes = await setEngineRoomKey({
    roomId: pa.roomId,
    keyEpoch: pa.keyEpoch,
    keyHex: pa.roomKeyHex,
  });
  if (!paRes.ok) {
    return { ok: false, loadedCount: 0, fingerprintHex: '', reason: paRes.reason };
  }
  firstFingerprint = fingerprint4BytesHex(hexToBytes(pa.roomKeyHex));

  for (const item of sealed) {
    const res = await setEngineRoomKey({
      roomId: item.roomId,
      keyEpoch: item.keyEpoch,
      keyHex: item.roomKeyHex,
    });
    if (!res.ok) {
      return {
        ok: false,
        loadedCount: loaded,
        fingerprintHex: firstFingerprint,
        reason: res.reason,
      };
    }
    loaded += 1;
  }

  return { ok: true, loadedCount: loaded, fingerprintHex: firstFingerprint };
}

/**
 * Parses a single `<roomId>:<keyEpoch>:<64-hex-key>` specification printed by scripts/dev/udp-inject.mjs
 * and installs it into native memory without storing or logging the key hex.
 */
export async function installDevRoomKeySpec(spec: string): Promise<DevRoomKeyInstallSummary> {
  if (!__DEV__) {
    return {
      ok: false,
      reason: 'DEV_ONLY',
      label: 'disabled',
      fingerprintHex: '',
      roomId: 0,
      keyEpoch: 0,
    };
  }
  const parts = spec.trim().split(':');
  if (parts.length !== 3) {
    return {
      ok: false,
      reason: 'INVALID_SPEC',
      label: 'invalid',
      fingerprintHex: '',
      roomId: 0,
      keyEpoch: 0,
    };
  }
  const roomId = Number(parts[0]);
  const keyEpoch = Number(parts[1]);
  const keyHex = parts[2].trim().toLowerCase();
  if (
    !Number.isInteger(roomId) ||
    roomId < 0 ||
    roomId > 0xffffffff ||
    !Number.isInteger(keyEpoch) ||
    keyEpoch < 0 ||
    keyEpoch > 255 ||
    !/^[0-9a-f]{64}$/.test(keyHex)
  ) {
    return {
      ok: false,
      reason: 'INVALID_SPEC',
      label: 'invalid',
      fingerprintHex: '',
      roomId: 0,
      keyEpoch: 0,
    };
  }
  const keyBytes = hexToBytes(keyHex);
  const fingerprintHex = fingerprint4BytesHex(keyBytes);
  keyBytes.fill(0);

  const res = await setEngineRoomKey({ roomId, keyEpoch, keyHex });
  return {
    ok: res.ok,
    reason: res.ok ? undefined : res.reason,
    label: `spec r=${roomId} e=${keyEpoch}`,
    fingerprintHex,
    roomId,
    keyEpoch,
  };
}

/**
 * Runs N consecutive start/stop cycles for fd/thread/SO_REUSEADDR verification (Step E #5).
 */
export async function runDevStartStopCycles(cycles: number = 10): Promise<{
  ok: boolean;
  completed: number;
  failedAt?: number;
  reason?: string;
}> {
  if (!__DEV__) {
    return { ok: false, completed: 0, reason: 'DEV_ONLY' };
  }
  for (let i = 1; i <= cycles; i += 1) {
    const startRes = await startEngine();
    if (!startRes.ok) {
      return { ok: false, completed: i - 1, failedAt: i, reason: startRes.reason };
    }
    await stopEngine();
  }
  return { ok: true, completed: cycles };
}
