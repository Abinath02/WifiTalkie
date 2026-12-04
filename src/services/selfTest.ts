import cryptoVectors from '../../spec/vectors/crypto.json';
import floorVectorsRaw from '../../spec/vectors/floor.json';
import packetVectorsRaw from '../../spec/vectors/packets.json';
import {
  DOMAIN_LABELS,
  RoomKeyring,
  buildPacketNonce,
  bytesToUtf8Strict,
  derivePacketSubkey,
  ed25519SignWithDomain,
  ed25519VerifyWithDomain,
  exportBackup,
  importBackup,
  openPacket,
  sealPacket,
  utf8ToBytes,
  x25519SharedSecret,
  type RandomSource,
} from '../core/crypto';
import { createInitialFloorState, reduce, type FloorEffect, type FloorEvent } from '../core/floor';
import {
  createKeyGrant,
  decodeCert,
  decodeJoinRequest,
  decodeJoinRequestText,
  deviceIdentityFromSeeds,
  encodeJoinRequest,
  encodeJoinRequestText,
  issueCert,
  issueRevocation,
  openKeyGrant,
  teamRootFromSeed,
  verifyCert,
  verifyRevocation,
  type MemberRoleValue,
} from '../core/identity';
import { createLogger } from '../core/logger';
import {
  PacketFlags,
  PacketType,
  bytesToHex,
  decode,
  encode,
  hexToBytes,
  type AudioCodecValue,
  type FloorActionValue,
  type FloorPriorityValue,
  type ProtocolPacket,
} from '../core/protocol';

const log = createLogger('selfTest');

export interface SelfTestItemResult {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface SelfTestGroupResult {
  group: string;
  passed: number;
  failed: number;
  items: SelfTestItemResult[];
}

export interface SelfTestTiming {
  label: string;
  ms: number;
  note?: string;
}

export interface SelfTestReport {
  runtime: string;
  devMode: boolean;
  allPassed: boolean;
  totalPassed: number;
  totalFailed: number;
  groups: SelfTestGroupResult[];
  timings: SelfTestTiming[];
  scryptCounterDelta: number;
  totalDurationMs: number;
}

export interface RunSelfTestOptions {
  includeHeavyScrypt?: boolean;
  onProgress?: (stage: string) => void;
  getTickCount?: () => number;
}

interface VectorCommonHeader {
  flags: number;
  senderShortIdHex: string;
  roomId: number;
  keyEpoch: number;
  sessionId: number;
}

interface ValidVoiceVectorPacket {
  type: 'VOICE';
  header: VectorCommonHeader;
  seq: number;
  timestamp: number;
  codec: number;
  payloadHex: string;
  secure?: boolean;
  tagHex?: string;
}

interface ValidFloorVectorPacket {
  type: 'FLOOR';
  header: VectorCommonHeader;
  action: number;
  priority: number;
  floorSeq: number;
  seq: number;
  secure?: boolean;
  tagHex?: string;
}

interface PacketVectorsFile {
  protocolVersion: number;
  valid: {
    name: string;
    description: string;
    packet: ValidVoiceVectorPacket | ValidFloorVectorPacket;
    hex: string;
  }[];
  malformed: {
    name: string;
    hex: string;
    expectReason: string;
  }[];
}

type VectorFloorEvent =
  | { type: 'PTT_DOWN'; priority?: number }
  | { type: 'PTT_UP' }
  | { type: 'TICK' }
  | {
      type: 'RX_FLOOR';
      senderShortIdHex: string;
      roomId: number;
      action: number;
      priority: number;
      floorSeq: number;
      seq: number;
    }
  | {
      type: 'RX_VOICE';
      senderShortIdHex: string;
      floorSeq?: number;
    };

interface FloorVectorsFile {
  scenarios: {
    name: string;
    config: {
      roomId: number;
      localShortIdHex: string;
      localPriority: number;
      heartbeatIntervalMs: number;
      watchdogMs: number;
      contentionWindowMs: number;
      maxTalkMs: number;
    };
    steps: {
      atMs: number;
      event: VectorFloorEvent;
      expectState: {
        status: 'IDLE' | 'TALKING' | 'RECEIVING';
        holderHex: string | null;
        priority?: number;
        floorSeq?: number | null;
        startedMs?: number;
        lastHeardMs?: number;
      };
      expectEffects: Record<string, unknown>[];
    }[];
  }[];
}

const packetVectors = packetVectorsRaw as PacketVectorsFile;
const floorVectors = floorVectorsRaw as FloorVectorsFile;

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  if (perf && typeof perf.now === 'function') {
    return perf.now();
  }
  return Date.now();
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function assertEq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function createQueuedRng(chunks: Uint8Array[]): RandomSource {
  let idx = 0;
  return {
    bytes(n: number): Uint8Array {
      const next = chunks[idx];
      idx += 1;
      if (!next || next.byteLength !== n) {
        throw new Error(`Queued RNG mismatch: expected ${n} bytes`);
      }
      return next.slice();
    },
  };
}

function createDeterministicRng(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state = state >>> 0;
        out[i] = state & 0xff;
      }
      return out;
    },
  };
}

function normalizeEffect(effect: FloorEffect): Record<string, unknown> {
  switch (effect.type) {
    case 'START_PLAYBACK':
      return { type: 'START_PLAYBACK', holderHex: bytesToHex(effect.holder) };
    case 'EMIT_BUSY':
      return { type: 'EMIT_BUSY', holderHex: bytesToHex(effect.holder) };
    case 'EMIT_FLOOR_LOST':
      return { type: 'EMIT_FLOOR_LOST', winnerHex: bytesToHex(effect.winner) };
    default:
      return { ...effect };
  }
}

function runCheck(name: string, fn: () => string | void): SelfTestItemResult {
  try {
    const detail = fn();
    return detail !== undefined ? { name, passed: true, detail } : { name, passed: true };
  } catch (e) {
    return {
      name,
      passed: false,
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}

async function runAsyncCheck(
  name: string,
  fn: () => Promise<string | void>
): Promise<SelfTestItemResult> {
  try {
    const detail = await fn();
    return detail !== undefined ? { name, passed: true, detail } : { name, passed: true };
  } catch (e) {
    return {
      name,
      passed: false,
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}

function summarizeGroup(group: string, items: SelfTestItemResult[]): SelfTestGroupResult {
  let passed = 0;
  let failed = 0;
  for (const item of items) {
    if (item.passed) {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return { group, passed, failed, items };
}

async function runCryptoVectorChecks(): Promise<SelfTestGroupResult> {
  const root = teamRootFromSeed(hexToBytes(cryptoVectors.identities.rootSeedHex));
  const member = deviceIdentityFromSeeds(
    hexToBytes(cryptoVectors.identities.memberSigningSeedHex),
    hexToBytes(cryptoVectors.identities.memberAgreementSeedHex)
  );

  const items: SelfTestItemResult[] = [];

  items.push(
    runCheck('identities (Ed25519/X25519/teamId/peerId/shortId)', () => {
      assertEq(bytesToHex(root.publicKey), cryptoVectors.identities.rootPubHex, 'rootPub');
      assertEq(bytesToHex(root.teamId), cryptoVectors.identities.teamIdHex, 'teamId');
      assertEq(
        bytesToHex(member.signingPublicKey),
        cryptoVectors.identities.memberSigningPubHex,
        'memberSigningPub'
      );
      assertEq(
        bytesToHex(member.agreementPublicKey),
        cryptoVectors.identities.memberAgreementPubHex,
        'memberAgreementPub'
      );
      assertEq(bytesToHex(member.peerId), cryptoVectors.identities.memberPeerIdHex, 'peerId');
      assertEq(
        bytesToHex(member.senderShortId),
        cryptoVectors.identities.memberSenderShortIdHex,
        'senderShortId'
      );
    })
  );

  items.push(
    runCheck('HKDF subkeys, nonces, sealed VOICE & FLOOR', () => {
      const roomKey = hexToBytes(cryptoVectors.packetAead.roomKeyHex);
      const shortId = hexToBytes(cryptoVectors.packetAead.senderShortIdHex);
      const { roomId, keyEpoch, sessionId, voice, floor } = cryptoVectors.packetAead;

      assertEq(
        bytesToHex(
          derivePacketSubkey(roomKey, PacketType.VOICE, roomId, keyEpoch, shortId, sessionId)
        ),
        voice.subkeyHex,
        'voiceSubkey'
      );
      assertEq(bytesToHex(buildPacketNonce(voice.seq)), voice.nonceHex, 'voiceNonce');

      const sealedVoice = sealPacket(
        {
          type: PacketType.VOICE,
          header: {
            flags: PacketFlags.SECURE,
            senderShortId: shortId,
            roomId,
            keyEpoch,
            sessionId,
          },
          seq: voice.seq,
          timestamp: voice.timestamp,
          codec: voice.codec as AudioCodecValue,
          payload: hexToBytes(voice.plaintextHex),
        },
        roomKey
      );
      assertEq(bytesToHex(sealedVoice), voice.wireHex, 'voiceWire');

      assertEq(
        bytesToHex(
          derivePacketSubkey(roomKey, PacketType.FLOOR, roomId, keyEpoch, shortId, sessionId)
        ),
        floor.subkeyHex,
        'floorSubkey'
      );
      assertEq(bytesToHex(buildPacketNonce(floor.seq)), floor.nonceHex, 'floorNonce');

      const sealedFloor = sealPacket(
        {
          type: PacketType.FLOOR,
          header: {
            flags: PacketFlags.SECURE,
            senderShortId: shortId,
            roomId,
            keyEpoch,
            sessionId,
          },
          action: floor.action as FloorActionValue,
          priority: floor.priority as FloorPriorityValue,
          floorSeq: floor.floorSeq,
          seq: floor.seq,
        },
        roomKey
      );
      assertEq(bytesToHex(sealedFloor), floor.wireHex, 'floorWire');

      const keyring = new RoomKeyring();
      keyring.setKey(roomId, keyEpoch, roomKey);

      const openedVoice = openPacket(hexToBytes(voice.wireHex), keyring);
      if (!openedVoice.ok || openedVoice.packet.type !== PacketType.VOICE) {
        throw new Error('Failed to open VOICE vector');
      }
      assertEq(bytesToHex(openedVoice.packet.payload), voice.plaintextHex, 'voicePlaintext');

      const openedFloor = openPacket(hexToBytes(floor.wireHex), keyring);
      if (!openedFloor.ok || openedFloor.packet.type !== PacketType.FLOOR) {
        throw new Error('Failed to open FLOOR vector');
      }
      assertEq(openedFloor.packet.action, floor.action, 'floorAction');
    })
  );

  items.push(
    runCheck('Member Certificate (issue + verifyCert)', () => {
      const certVec = cryptoVectors.certificate;
      const issued = issueCert(
        {
          teamId: root.teamId,
          signingPub: member.signingPublicKey,
          agreementPub: member.agreementPublicKey,
          role: certVec.role as MemberRoleValue,
          issuedAt: certVec.issuedAt,
          notAfter: certVec.notAfter,
          name: certVec.name,
        },
        root.privateKey
      );
      assertEq(bytesToHex(issued), certVec.wireHex, 'certWire');

      const verified = verifyCert(
        hexToBytes(certVec.wireHex),
        root.publicKey,
        certVec.issuedAt + 10
      );
      if (!verified.ok) {
        throw new Error(`verifyCert failed: ${verified.reason}`);
      }
      assertEq(verified.cert.name, certVec.name, 'certName');
    })
  );

  items.push(
    runCheck('Revocation Record (issue + verifyRevocation)', () => {
      const revVec = cryptoVectors.revocation;
      const issued = issueRevocation(
        {
          teamId: root.teamId,
          revokedPeerId: hexToBytes(revVec.revokedPeerIdHex),
          revSeq: revVec.revSeq,
          issuedAt: revVec.issuedAt,
        },
        root.privateKey
      );
      assertEq(bytesToHex(issued), revVec.wireHex, 'revWire');

      const verified = verifyRevocation(hexToBytes(revVec.wireHex), root.publicKey);
      if (!verified.ok) {
        throw new Error(`verifyRevocation failed: ${verified.reason}`);
      }
      assertEq(verified.record.revSeq, revVec.revSeq, 'revSeq');
    })
  );

  items.push(
    runCheck('KeyGrant (create + openKeyGrant)', () => {
      const kgVec = cryptoVectors.keyGrant;
      const created = createKeyGrant(
        {
          teamId: root.teamId,
          roomId: kgVec.roomId,
          keyEpoch: kgVec.keyEpoch,
          recipientPeerId: member.peerId,
          recipientAgreementPub: member.agreementPublicKey,
          roomKey: hexToBytes(kgVec.roomKeyHex),
        },
        root.privateKey,
        createQueuedRng([]),
        hexToBytes(kgVec.ephemeralPrivHex)
      );
      assertEq(bytesToHex(created), kgVec.wireHex, 'keyGrantWire');

      const opened = openKeyGrant(hexToBytes(kgVec.wireHex), member, root.publicKey);
      if (!opened.ok) {
        throw new Error(`openKeyGrant failed: ${opened.reason}`);
      }
      assertEq(bytesToHex(opened.grant.roomKey), kgVec.roomKeyHex, 'openedRoomKey');
    })
  );

  items.push(
    runCheck('JoinRequest (encode + WTREQ1 text + verify PoP)', () => {
      const jrVec = cryptoVectors.joinRequest;
      const encoded = encodeJoinRequest(member, jrVec.name);
      assertEq(bytesToHex(encoded), jrVec.wireHex, 'joinRequestWire');
      assertEq(encodeJoinRequestText(encoded), jrVec.text, 'joinRequestText');

      const decBin = decodeJoinRequest(hexToBytes(jrVec.wireHex));
      if (!decBin.ok) {
        throw new Error(`decodeJoinRequest failed: ${decBin.reason}`);
      }
      assertEq(decBin.request.name, jrVec.name, 'joinRequestName');

      const decText = decodeJoinRequestText(jrVec.text);
      if (!decText.ok) {
        throw new Error(`decodeJoinRequestText failed: ${decText.reason}`);
      }
      assertEq(decText.request.name, jrVec.name, 'joinRequestTextName');
    })
  );

  items.push(
    await runAsyncCheck('WTB1 Admin Backup (tiny scrypt params log2N=10)', async () => {
      const bVec = cryptoVectors.backup;
      const rng = createQueuedRng([hexToBytes(bVec.saltHex), hexToBytes(bVec.nonceHex)]);
      const exported = await exportBackup(
        hexToBytes(bVec.rootPrivateKeyHex),
        bVec.passphrase,
        rng,
        bVec.params
      );
      if (!exported.ok) {
        throw new Error(`exportBackup failed: ${exported.reason}`);
      }
      assertEq(bytesToHex(exported.data), bVec.wireHex, 'backupWire');

      const imported = await importBackup(hexToBytes(bVec.wireHex), bVec.passphrase);
      if (!imported.ok) {
        throw new Error(`importBackup failed: ${imported.reason}`);
      }
      assertEq(bytesToHex(imported.rootPrivateKey), bVec.rootPrivateKeyHex, 'backupRootKey');
    })
  );

  return summarizeGroup('Crypto Vectors (crypto.json)', items);
}

function runPacketVectorChecks(): SelfTestGroupResult {
  const items: SelfTestItemResult[] = [];

  for (const vector of packetVectors.valid) {
    items.push(
      runCheck(`valid:${vector.name}`, () => {
        const expectedBytes = hexToBytes(vector.hex);
        let packet: ProtocolPacket;
        if (vector.packet.type === 'VOICE') {
          packet = {
            type: PacketType.VOICE,
            header: {
              flags: vector.packet.header.flags,
              senderShortId: hexToBytes(vector.packet.header.senderShortIdHex),
              roomId: vector.packet.header.roomId,
              keyEpoch: vector.packet.header.keyEpoch,
              sessionId: vector.packet.header.sessionId,
            },
            seq: vector.packet.seq,
            timestamp: vector.packet.timestamp,
            codec: vector.packet.codec as AudioCodecValue,
            payload: hexToBytes(vector.packet.payloadHex),
            ...(vector.packet.secure !== undefined ? { secure: vector.packet.secure } : {}),
            ...(vector.packet.tagHex !== undefined
              ? { tag: hexToBytes(vector.packet.tagHex) }
              : {}),
          };
        } else {
          packet = {
            type: PacketType.FLOOR,
            header: {
              flags: vector.packet.header.flags,
              senderShortId: hexToBytes(vector.packet.header.senderShortIdHex),
              roomId: vector.packet.header.roomId,
              keyEpoch: vector.packet.header.keyEpoch,
              sessionId: vector.packet.header.sessionId,
            },
            action: vector.packet.action as FloorActionValue,
            priority: vector.packet.priority as FloorPriorityValue,
            floorSeq: vector.packet.floorSeq,
            seq: vector.packet.seq,
            ...(vector.packet.secure !== undefined ? { secure: vector.packet.secure } : {}),
            ...(vector.packet.tagHex !== undefined
              ? { tag: hexToBytes(vector.packet.tagHex) }
              : {}),
          };
        }

        assertEq(bytesToHex(encode(packet)), vector.hex, 'encode');
        const decoded = decode(expectedBytes);
        if (!decoded.ok) {
          throw new Error(`decode failed: ${decoded.reason}`);
        }
        assertEq(decoded.packet.header.flags, vector.packet.header.flags, 'flags');
        assertEq(
          bytesToHex(decoded.packet.header.senderShortId),
          vector.packet.header.senderShortIdHex,
          'senderShortId'
        );
        assertEq(decoded.packet.header.roomId, vector.packet.header.roomId, 'roomId');
        assertEq(decoded.packet.header.keyEpoch, vector.packet.header.keyEpoch, 'keyEpoch');
        assertEq(decoded.packet.header.sessionId, vector.packet.header.sessionId, 'sessionId');
      })
    );
  }

  for (const malformed of packetVectors.malformed) {
    items.push(
      runCheck(`malformed:${malformed.name}`, () => {
        const result = decode(hexToBytes(malformed.hex));
        if (result.ok) {
          throw new Error(`Expected rejection ${malformed.expectReason}, got ok`);
        }
        assertEq(result.reason, malformed.expectReason, 'reason');
      })
    );
  }

  return summarizeGroup('Packet Vectors (packets.json)', items);
}

function runFloorScenarioChecks(): SelfTestGroupResult {
  const items: SelfTestItemResult[] = [];

  for (const scenario of floorVectors.scenarios) {
    items.push(
      runCheck(scenario.name, () => {
        let state = createInitialFloorState({
          roomId: scenario.config.roomId,
          localShortId: hexToBytes(scenario.config.localShortIdHex),
          localPriority: scenario.config.localPriority as FloorPriorityValue,
          heartbeatIntervalMs: scenario.config.heartbeatIntervalMs,
          watchdogMs: scenario.config.watchdogMs,
          contentionWindowMs: scenario.config.contentionWindowMs,
          maxTalkMs: scenario.config.maxTalkMs,
        });

        for (let stepIdx = 0; stepIdx < scenario.steps.length; stepIdx += 1) {
          const step = scenario.steps[stepIdx];
          let event: FloorEvent;
          switch (step.event.type) {
            case 'PTT_DOWN':
              event = {
                type: 'PTT_DOWN',
                ...(step.event.priority !== undefined
                  ? { priority: step.event.priority as FloorPriorityValue }
                  : {}),
              };
              break;
            case 'PTT_UP':
              event = { type: 'PTT_UP' };
              break;
            case 'TICK':
              event = { type: 'TICK' };
              break;
            case 'RX_FLOOR':
              event = {
                type: 'RX_FLOOR',
                packet: {
                  type: PacketType.FLOOR,
                  header: {
                    flags: 0,
                    senderShortId: hexToBytes(step.event.senderShortIdHex),
                    roomId: step.event.roomId,
                    keyEpoch: 0,
                    sessionId: 1,
                  },
                  action: step.event.action as FloorActionValue,
                  priority: step.event.priority as FloorPriorityValue,
                  floorSeq: step.event.floorSeq,
                  seq: step.event.seq,
                },
              };
              break;
            case 'RX_VOICE':
              event = {
                type: 'RX_VOICE',
                senderShortId: hexToBytes(step.event.senderShortIdHex),
                ...(step.event.floorSeq !== undefined ? { floorSeq: step.event.floorSeq } : {}),
              };
              break;
          }

          const transition = reduce(state, event, step.atMs);
          state = transition.state;

          assertEq(state.status, step.expectState.status, `step[${stepIdx}].status`);
          assertEq(
            state.holder ? bytesToHex(state.holder.shortId) : null,
            step.expectState.holderHex,
            `step[${stepIdx}].holderHex`
          );
          if (state.holder !== null) {
            if (step.expectState.priority !== undefined) {
              assertEq(
                state.holder.priority,
                step.expectState.priority,
                `step[${stepIdx}].priority`
              );
            }
            if (step.expectState.floorSeq !== undefined) {
              assertEq(
                state.holder.floorSeq,
                step.expectState.floorSeq,
                `step[${stepIdx}].floorSeq`
              );
            }
          }

          const gotEffects = JSON.stringify(transition.effects.map(normalizeEffect));
          const expEffects = JSON.stringify(step.expectEffects);
          assertEq(gotEffects, expEffects, `step[${stepIdx}].effects`);
        }
      })
    );
  }

  return summarizeGroup('Floor Scenarios (floor.json)', items);
}

function runHermesChecks(): SelfTestGroupResult {
  const items: SelfTestItemResult[] = [];

  items.push(
    runCheck('BigInt available & 64-bit arithmetic', () => {
      if (typeof BigInt !== 'function') {
        throw new Error('Global BigInt is unavailable');
      }
      const shifted = BigInt(1) << BigInt(64);
      assertEq(shifted.toString(), '18446744073709551616', '2^64');
      return 'BigInt OK (2^64 verified)';
    })
  );

  items.push(
    runCheck('UTF-8 codec & TextEncoder/TextDecoder availability', () => {
      const g = globalThis as {
        TextEncoder?: new () => { encode: (s: string) => Uint8Array };
        TextDecoder?: new (
          label?: string,
          opts?: { fatal?: boolean }
        ) => {
          decode: (b: Uint8Array) => string;
        };
      };
      const hasTE = typeof g.TextEncoder === 'function';
      const hasTD = typeof g.TextDecoder === 'function';

      // Verify pure RFC 3629 UTF-8 codec used by src/core (never relies on global TextEncoder/TextDecoder)
      const sample = 'Alpha-1 \u00E9 \u2603 \u{1F4FB}';
      const encoded = utf8ToBytes(sample);
      const decoded = bytesToUtf8Strict(encoded);
      assertEq(decoded, sample, 'pure utf8 roundtrip');
      assertEq(bytesToUtf8Strict(new Uint8Array([0xc0, 0xaf])), null, 'overlong rejected');
      assertEq(bytesToUtf8Strict(new Uint8Array([0xed, 0xa0, 0x80])), null, 'surrogate rejected');
      assertEq(bytesToUtf8Strict(new Uint8Array([0xff])), null, '0xFF rejected');

      if (hasTE && g.TextEncoder) {
        const teBytes = new g.TextEncoder().encode(sample);
        assertEq(bytesToHex(teBytes), bytesToHex(encoded), 'TextEncoder parity');
      }
      return `pure RFC3629 OK; global TextEncoder=${String(hasTE)}, TextDecoder=${String(hasTD)}`;
    })
  );

  items.push(
    runCheck('String.prototype.normalize("NFKC") full-width ASCII', () => {
      const fullWidth = '\uFF50\uFF41\uFF53\uFF53\uFF57\uFF4F\uFF52\uFF44\uFF11\uFF12\uFF13'; // "ｐａｓｓｗｏｒｄ１２３"
      if (typeof fullWidth.normalize !== 'function') {
        throw new Error('String.prototype.normalize is not a function');
      }
      const normalized = fullWidth.normalize('NFKC');
      assertEq(normalized, 'password123', 'NFKC normalization');
      return 'NFKC("ｐａｓｓｗｏｒｄ１２３") === "password123"';
    })
  );

  items.push(
    runCheck('Cert-name strictness (invalid UTF-8 & control chars rejected)', () => {
      const validWire = hexToBytes(cryptoVectors.certificate.wireHex);
      // Corrupt name bytes (offset 107) with invalid UTF-8 0xFF
      const badUtf8 = validWire.slice();
      badUtf8[107] = 0xff;
      const resUtf8 = decodeCert(badUtf8);
      if (resUtf8.ok || resUtf8.reason !== 'BAD_NAME') {
        throw new Error(`Expected BAD_NAME for 0xFF, got ${JSON.stringify(resUtf8)}`);
      }

      // Corrupt name bytes with NUL (0x00), LF (0x0A), and DEL (0x7F)
      for (const ctrl of [0x00, 0x0a, 0x1f, 0x7f]) {
        const badCtrl = validWire.slice();
        badCtrl[107] = ctrl;
        const resCtrl = decodeCert(badCtrl);
        if (resCtrl.ok || resCtrl.reason !== 'BAD_NAME') {
          throw new Error(`Expected BAD_NAME for control 0x${ctrl.toString(16)}`);
        }
      }
      return 'Rejected 0xFF, 0x00, 0x0A, 0x1F, 0x7F as BAD_NAME';
    })
  );

  return summarizeGroup('Hermes Runtime Checks', items);
}

async function runTimings(
  includeHeavyScrypt: boolean,
  onProgress?: (stage: string) => void,
  getTickCount?: () => number
): Promise<{ timings: SelfTestTiming[]; scryptCounterDelta: number }> {
  const timings: SelfTestTiming[] = [];
  const root = teamRootFromSeed(hexToBytes(cryptoVectors.identities.rootSeedHex));
  const member = deviceIdentityFromSeeds(
    hexToBytes(cryptoVectors.identities.memberSigningSeedHex),
    hexToBytes(cryptoVectors.identities.memberAgreementSeedHex)
  );
  const certWire = hexToBytes(cryptoVectors.certificate.wireHex);
  const msg = utf8ToBytes('benchmark-payload-message-32-bytes!!');

  onProgress?.('Benchmarking Ed25519 / X25519 / AES-GCM...');
  await yieldFrame();

  // 1. Ed25519 sign
  const tSign0 = nowMs();
  const sig = ed25519SignWithDomain(root.privateKey, DOMAIN_LABELS.CERT, msg);
  const tSign1 = nowMs();
  timings.push({ label: 'Ed25519 sign (1x)', ms: tSign1 - tSign0 });

  // 2. Ed25519 verify
  const tVer0 = nowMs();
  const sigOk = ed25519VerifyWithDomain(root.publicKey, DOMAIN_LABELS.CERT, msg, sig);
  const tVer1 = nowMs();
  if (!sigOk) {
    throw new Error('Benchmark Ed25519 verify unexpectedly failed');
  }
  timings.push({ label: 'Ed25519 verify (1x)', ms: tVer1 - tVer0 });

  // 3. X25519 shared secret
  const tX0 = nowMs();
  const shared = x25519SharedSecret(
    member.agreementPrivateKey,
    hexToBytes(cryptoVectors.keyGrant.ephemeralPubHex)
  );
  const tX1 = nowMs();
  if (shared === null) {
    throw new Error('Benchmark X25519 failed');
  }
  timings.push({ label: 'X25519 shared secret (1x)', ms: tX1 - tX0 });

  // 4. 1 secure VOICE seal + open (60-byte Opus frame)
  const roomKey = hexToBytes(cryptoVectors.packetAead.roomKeyHex);
  const keyring = new RoomKeyring();
  keyring.setKey(1, 1, roomKey);
  const voicePayload = new Uint8Array(60);
  voicePayload.fill(0x5a);

  const tPkt0 = nowMs();
  const sealed1 = sealPacket(
    {
      type: PacketType.VOICE,
      header: {
        flags: PacketFlags.SECURE,
        senderShortId: member.senderShortId,
        roomId: 1,
        keyEpoch: 1,
        sessionId: 0x12345678,
      },
      seq: 1,
      timestamp: 320,
      codec: 1,
      payload: voicePayload,
    },
    roomKey
  );
  const opened1 = openPacket(sealed1, keyring);
  const tPkt1 = nowMs();
  if (!opened1.ok) {
    throw new Error(`Benchmark VOICE open failed: ${opened1.reason}`);
  }
  timings.push({ label: 'VOICE seal+open (1x, 60B)', ms: tPkt1 - tPkt0 });

  // 5. 50 sealed VOICE packets (1 second of 20ms PTT audio)
  const t50_0 = nowMs();
  for (let i = 0; i < 50; i += 1) {
    const sealed = sealPacket(
      {
        type: PacketType.VOICE,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: member.senderShortId,
          roomId: 1,
          keyEpoch: 1,
          sessionId: 0x12345678,
        },
        seq: 100 + i,
        timestamp: (100 + i) * 320,
        codec: 1,
        payload: voicePayload,
      },
      roomKey
    );
    const opened = openPacket(sealed, keyring);
    if (!opened.ok) {
      throw new Error(`50-packet benchmark failed at #${i}`);
    }
  }
  const t50_1 = nowMs();
  timings.push({
    label: 'VOICE seal+open (50x / 1s audio)',
    ms: t50_1 - t50_0,
    note: `${((t50_1 - t50_0) / 50).toFixed(2)} ms/pkt`,
  });

  // 6. verifyCert x50
  onProgress?.('Benchmarking verifyCert x50...');
  await yieldFrame();
  const tCert0 = nowMs();
  for (let i = 0; i < 50; i += 1) {
    const res = verifyCert(certWire, root.publicKey, cryptoVectors.certificate.issuedAt + 10);
    if (!res.ok) {
      throw new Error(`verifyCert x50 failed at #${i}`);
    }
  }
  const tCert1 = nowMs();
  timings.push({
    label: 'verifyCert (50x)',
    ms: tCert1 - tCert0,
    note: `${((tCert1 - tCert0) / 50).toFixed(2)} ms/cert`,
  });

  // 7 & 8. scryptAsync at log2N=14 and log2N=15 (r=8, p=1)
  let scryptCounterDelta = 0;
  if (includeHeavyScrypt) {
    const benchRng = createDeterministicRng(0xbeef1234);
    const ticksBefore = getTickCount?.() ?? 0;

    onProgress?.('Benchmarking scryptAsync (log2N=14, r=8, p=1)...');
    await yieldFrame();
    const tS14_0 = nowMs();
    const exp14 = await exportBackup(root.privateKey, 'benchmark-passphrase-14', benchRng, {
      log2N: 14,
      r: 8,
      p: 1,
    });
    const tS14_1 = nowMs();
    if (!exp14.ok) {
      throw new Error(`scrypt log2N=14 failed: ${exp14.reason}`);
    }
    timings.push({ label: 'scryptAsync log2N=14 (r=8, p=1)', ms: tS14_1 - tS14_0 });

    onProgress?.('Benchmarking scryptAsync (log2N=15, r=8, p=1)...');
    await yieldFrame();
    const tS15_0 = nowMs();
    const exp15 = await exportBackup(root.privateKey, 'benchmark-passphrase-15', benchRng, {
      log2N: 15,
      r: 8,
      p: 1,
    });
    const tS15_1 = nowMs();
    if (!exp15.ok) {
      throw new Error(`scrypt log2N=15 failed: ${exp15.reason}`);
    }
    timings.push({ label: 'scryptAsync log2N=15 (r=8, p=1)', ms: tS15_1 - tS15_0 });

    const ticksAfter = getTickCount?.() ?? 0;
    scryptCounterDelta = ticksAfter - ticksBefore;
  }

  return { timings, scryptCounterDelta };
}

export async function runOnDeviceSelfTest(
  options: RunSelfTestOptions = {}
): Promise<SelfTestReport> {
  const startTotal = nowMs();
  const includeHeavyScrypt = options.includeHeavyScrypt ?? true;
  const isHermes = Boolean((globalThis as { HermesInternal?: unknown }).HermesInternal);
  const runtime = isHermes ? 'Hermes' : 'JS (non-Hermes)';
  const devMode = typeof __DEV__ === 'boolean' ? __DEV__ : false;

  options.onProgress?.('Running crypto vectors...');
  await yieldFrame();
  const cryptoGroup = await runCryptoVectorChecks();

  options.onProgress?.('Running packet vectors...');
  await yieldFrame();
  const packetGroup = runPacketVectorChecks();

  options.onProgress?.('Running floor scenarios...');
  await yieldFrame();
  const floorGroup = runFloorScenarioChecks();

  options.onProgress?.('Running Hermes checks...');
  await yieldFrame();
  const hermesGroup = runHermesChecks();

  const groups = [cryptoGroup, packetGroup, floorGroup, hermesGroup];
  const { timings, scryptCounterDelta } = await runTimings(
    includeHeavyScrypt,
    options.onProgress,
    options.getTickCount
  );

  let totalPassed = 0;
  let totalFailed = 0;
  for (const g of groups) {
    totalPassed += g.passed;
    totalFailed += g.failed;
  }

  const report: SelfTestReport = {
    runtime,
    devMode,
    allPassed: totalFailed === 0,
    totalPassed,
    totalFailed,
    groups,
    timings,
    scryptCounterDelta,
    totalDurationMs: nowMs() - startTotal,
  };

  log.info('On-device self-test completed', {
    runtime: report.runtime,
    devMode: report.devMode,
    allPassed: report.allPassed,
    totalPassed: report.totalPassed,
    totalFailed: report.totalFailed,
    scryptCounterDelta: report.scryptCounterDelta,
    timings: report.timings.map((t) => `${t.label}: ${t.ms.toFixed(1)}ms`),
  });

  return report;
}

export function formatSelfTestReportText(report: SelfTestReport): string {
  const lines: string[] = [
    `=== WifiTalkie Self-Test (${report.runtime} | ${report.devMode ? 'DEV' : 'RELEASE'}) ===`,
    `Status: ${report.allPassed ? 'PASS' : 'FAIL'} (${report.totalPassed} passed, ${report.totalFailed} failed, ${report.totalDurationMs.toFixed(0)} ms)`,
    '',
    '--- Groups ---',
  ];
  for (const g of report.groups) {
    lines.push(
      `[${g.failed === 0 ? 'PASS' : 'FAIL'}] ${g.group}: ${g.passed}/${g.passed + g.failed}`
    );
    for (const item of g.items) {
      if (!item.passed || g.group.includes('Hermes')) {
        lines.push(
          `  ${item.passed ? 'OK' : 'FAIL'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`
        );
      }
    }
  }
  lines.push('', '--- Timings ---');
  for (const t of report.timings) {
    lines.push(`  ${t.label}: ${t.ms.toFixed(2)} ms${t.note ? ` (${t.note})` : ''}`);
  }
  lines.push(`  UI ticks during scrypt: ${report.scryptCounterDelta}`);
  return lines.join('\n');
}
