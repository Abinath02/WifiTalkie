import floorVectorsRaw from '../../../spec/vectors/floor.json';
import packetVectorsRaw from '../../../spec/vectors/packets.json';
import { createInitialFloorState, reduce, type FloorEffect, type FloorEvent } from '../floor';
import {
  PacketType,
  bytesToHex,
  decode,
  encode,
  hexToBytes,
  type AudioCodecValue,
  type FloorActionValue,
  type FloorPriorityValue,
  type ProtocolPacket,
} from '../protocol';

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

interface VectorExpectState {
  status: 'IDLE' | 'TALKING' | 'RECEIVING';
  holderHex: string | null;
  priority?: number;
  floorSeq?: number | null;
  startedMs?: number;
  lastHeardMs?: number;
}

type NormalizedEffect =
  | {
      type: 'SEND_FLOOR';
      action: number;
      priority: number;
      floorSeq: number;
      repeat: number;
    }
  | { type: 'START_CAPTURE' }
  | { type: 'STOP_CAPTURE' }
  | { type: 'START_PLAYBACK'; holderHex: string }
  | { type: 'STOP_PLAYBACK' }
  | { type: 'EMIT_BUSY'; holderHex: string }
  | { type: 'EMIT_FLOOR_LOST'; winnerHex: string }
  | { type: 'EMIT_IDLE' };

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
      expectState: VectorExpectState;
      expectEffects: NormalizedEffect[];
    }[];
  }[];
}

const packetVectors = packetVectorsRaw as PacketVectorsFile;
const floorVectors = floorVectorsRaw as FloorVectorsFile;

function normalizeEffect(effect: FloorEffect): NormalizedEffect {
  switch (effect.type) {
    case 'START_PLAYBACK':
      return { type: 'START_PLAYBACK', holderHex: bytesToHex(effect.holder) };
    case 'EMIT_BUSY':
      return { type: 'EMIT_BUSY', holderHex: bytesToHex(effect.holder) };
    case 'EMIT_FLOOR_LOST':
      return { type: 'EMIT_FLOOR_LOST', winnerHex: bytesToHex(effect.winner) };
    default:
      return effect;
  }
}

describe('spec/vectors/packets.json', () => {
  for (const vector of packetVectors.valid) {
    it(`encodes and decodes valid vector: ${vector.name}`, () => {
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
          ...(vector.packet.tagHex !== undefined ? { tag: hexToBytes(vector.packet.tagHex) } : {}),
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
          ...(vector.packet.tagHex !== undefined ? { tag: hexToBytes(vector.packet.tagHex) } : {}),
        };
      }

      // 1. Encode matches hand-derived hex
      const encoded = encode(packet);
      expect(bytesToHex(encoded)).toBe(vector.hex);

      // 2. Decode matches expected fields
      const decoded = decode(expectedBytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) {
        throw new Error(`Expected valid decode for ${vector.name}, got ${decoded.reason}`);
      }

      expect(decoded.packet.header.flags).toBe(vector.packet.header.flags);
      expect(bytesToHex(decoded.packet.header.senderShortId)).toBe(
        vector.packet.header.senderShortIdHex
      );
      expect(decoded.packet.header.roomId).toBe(vector.packet.header.roomId);
      expect(decoded.packet.header.keyEpoch).toBe(vector.packet.header.keyEpoch);
      expect(decoded.packet.header.sessionId).toBe(vector.packet.header.sessionId);

      if (vector.packet.type === 'VOICE') {
        expect(decoded.packet.type).toBe(PacketType.VOICE);
        if (decoded.packet.type === PacketType.VOICE) {
          expect(decoded.packet.seq).toBe(vector.packet.seq);
          expect(decoded.packet.timestamp).toBe(vector.packet.timestamp);
          expect(decoded.packet.codec).toBe(vector.packet.codec);
          expect(bytesToHex(decoded.packet.payload)).toBe(vector.packet.payloadHex);
          expect(decoded.packet.secure).toBe(vector.packet.secure === true);
          if (vector.packet.tagHex !== undefined) {
            expect(decoded.packet.tag).toBeDefined();
            expect(bytesToHex(decoded.packet.tag!)).toBe(vector.packet.tagHex);
          } else {
            expect(decoded.packet.tag).toBeUndefined();
          }
        }
      } else {
        expect(decoded.packet.type).toBe(PacketType.FLOOR);
        if (decoded.packet.type === PacketType.FLOOR) {
          expect(decoded.packet.action).toBe(vector.packet.action);
          expect(decoded.packet.priority).toBe(vector.packet.priority);
          expect(decoded.packet.floorSeq).toBe(vector.packet.floorSeq);
          expect(decoded.packet.seq).toBe(vector.packet.seq);
          expect(decoded.packet.secure).toBe(vector.packet.secure === true);
          if (vector.packet.tagHex !== undefined) {
            expect(decoded.packet.tag).toBeDefined();
            expect(bytesToHex(decoded.packet.tag!)).toBe(vector.packet.tagHex);
          } else {
            expect(decoded.packet.tag).toBeUndefined();
          }
        }
      }
    });
  }

  for (const malformed of packetVectors.malformed) {
    it(`rejects malformed vector: ${malformed.name}`, () => {
      const result = decode(hexToBytes(malformed.hex));
      expect(result).toEqual({ ok: false, reason: malformed.expectReason });
    });
  }
});

describe('spec/vectors/floor.json', () => {
  for (const scenario of floorVectors.scenarios) {
    it(`passes floor scenario: ${scenario.name}`, () => {
      let state = createInitialFloorState({
        roomId: scenario.config.roomId,
        localShortId: hexToBytes(scenario.config.localShortIdHex),
        localPriority: scenario.config.localPriority as FloorPriorityValue,
        heartbeatIntervalMs: scenario.config.heartbeatIntervalMs,
        watchdogMs: scenario.config.watchdogMs,
        contentionWindowMs: scenario.config.contentionWindowMs,
        maxTalkMs: scenario.config.maxTalkMs,
      });

      for (const step of scenario.steps) {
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

        expect(state.status).toBe(step.expectState.status);
        expect(state.holder ? bytesToHex(state.holder.shortId) : null).toBe(
          step.expectState.holderHex
        );
        if (state.holder !== null) {
          if (step.expectState.priority !== undefined) {
            expect(state.holder.priority).toBe(step.expectState.priority);
          }
          if (step.expectState.floorSeq !== undefined) {
            expect(state.holder.floorSeq).toBe(step.expectState.floorSeq);
          }
          if (step.expectState.startedMs !== undefined) {
            expect(state.holder.startedMs).toBe(step.expectState.startedMs);
          }
          if (step.expectState.lastHeardMs !== undefined) {
            expect(state.holder.lastHeardMs).toBe(step.expectState.lastHeardMs);
          }
        }

        expect(transition.effects.map(normalizeEffect)).toEqual(step.expectEffects);
      }
    });
  }
});
