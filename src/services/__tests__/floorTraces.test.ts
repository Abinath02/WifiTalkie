import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  DEFAULT_FLOOR_TIMING,
  createInitialFloorState,
  reduce,
  type FloorEffect,
  type FloorEvent,
  type FloorState,
} from '../../core/floor';
import {
  FloorAction,
  FloorPriority,
  PacketType,
  bytesToHex,
  hexToBytes,
  type FloorActionValue,
  type FloorPriorityValue,
} from '../../core/protocol';

declare const __dirname: string;

const TRACES_PATH = path.join(__dirname, '..', '..', '..', 'spec', 'vectors', 'floor_traces.json');
const STANDARD_TRACE_COUNT = 270;
const WRAP_TRACE_COUNT = 40;
const TRACE_COUNT = STANDARD_TRACE_COUNT + WRAP_TRACE_COUNT;
const MIN_STEPS_PER_TRACE = 10;
const MAX_STEPS_PER_TRACE = 14;
const MAX_FILE_BYTES = 1_500_000;

interface SerializedPeerFloorSeq {
  floorSeq: number;
  ended: boolean;
}

interface SerializedHolder {
  shortIdHex: string;
  priority: number;
  floorSeq: number | null;
  lastHeardMs: number;
  startedMs: number;
}

interface SerializedFloorState {
  status: 'IDLE' | 'TALKING' | 'RECEIVING';
  holder: SerializedHolder | null;
  localFloorSeq: number;
  lastHeartbeatSentMs: number | null;
  peerLastFloorSeq: Record<string, SerializedPeerFloorSeq>;
}

type SerializedFloorEvent =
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

type SerializedFloorEffect =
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

interface TraceConfig {
  roomId: number;
  localShortIdHex: string;
  localPriority: number;
  heartbeatIntervalMs: number;
  watchdogMs: number;
  contentionWindowMs: number;
  maxTalkMs: number;
}

interface TraceStep {
  atMs: number;
  event: SerializedFloorEvent;
  expectState: SerializedFloorState;
  expectEffects: SerializedFloorEffect[];
}

interface FloorTrace {
  seed: number;
  initialLocalFloorSeq?: number;
  config: TraceConfig;
  steps: TraceStep[];
}

interface FloorTracesFile {
  _comment: string;
  traceCount: number;
  totalSteps: number;
  traces: FloorTrace[];
}

/** Deterministic Mulberry32 PRNG (no Math.random). */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, minInclusive: number, maxInclusive: number): number {
  return minInclusive + Math.floor(rng() * (maxInclusive - minInclusive + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

const LOCAL_SHORT_IDS = [
  '0102030405060708',
  '7f00000000000001',
  '8000000000000001',
  'fe10203040506070',
] as const;

const REMOTE_PEER_SETS: readonly (readonly [string, string, string])[] = [
  ['0000000000000001', '7f00000000000000', '8000000000000000'],
  ['7effffffffffffff', '7f00000000000002', '8000000000000002'],
  ['0102030405060707', '8000000000000000', 'ff00000000000001'],
  ['0011223344556677', '7f11223344556677', '8011223344556677'],
];

const ROOM_IDS = [1, 42, 1024, 2147483648, 4294967295] as const;

const PRIORITIES: readonly FloorPriorityValue[] = [
  FloorPriority.NORMAL,
  FloorPriority.SUPERVISOR,
  FloorPriority.ADMIN,
  FloorPriority.EMERGENCY,
];

const ACTIONS: readonly FloorActionValue[] = [
  FloorAction.START,
  FloorAction.HEARTBEAT,
  FloorAction.STOP,
];

const BOUNDARY_DELTAS = [
  0, 1, 50, 100, 199, 200, 201, 350, 499, 500, 501, 1000, 1499, 1500, 1501, 59999, 60000, 60001,
] as const;

function serializeState(state: FloorState): SerializedFloorState {
  const sortedPeerKeys = Object.keys(state.peerLastFloorSeq).sort();
  const peerLastFloorSeq: Record<string, SerializedPeerFloorSeq> = {};
  for (const key of sortedPeerKeys) {
    const rec = state.peerLastFloorSeq[key];
    peerLastFloorSeq[key] = { floorSeq: rec.floorSeq, ended: rec.ended };
  }
  return {
    status: state.status,
    holder:
      state.holder === null
        ? null
        : {
            shortIdHex: bytesToHex(state.holder.shortId),
            priority: state.holder.priority,
            floorSeq: state.holder.floorSeq,
            lastHeardMs: state.holder.lastHeardMs,
            startedMs: state.holder.startedMs,
          },
    localFloorSeq: state.localFloorSeq,
    lastHeartbeatSentMs: state.lastHeartbeatSentMs,
    peerLastFloorSeq,
  };
}

function serializeEffect(effect: FloorEffect): SerializedFloorEffect {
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

function generateSingleTrace(seed: number, initialLocalFloorSeq?: number): FloorTrace {
  const rng = createPrng(seed * 2654435761 + 17);
  const localShortIdHex = LOCAL_SHORT_IDS[(seed - 1) % LOCAL_SHORT_IDS.length];
  const remotePeers = REMOTE_PEER_SETS[(seed - 1) % REMOTE_PEER_SETS.length];
  const roomId = ROOM_IDS[(seed - 1) % ROOM_IDS.length];
  const localPriority = PRIORITIES[randInt(rng, 0, PRIORITIES.length - 1)];

  const config: TraceConfig = {
    roomId,
    localShortIdHex,
    localPriority,
    heartbeatIntervalMs: DEFAULT_FLOOR_TIMING.heartbeatIntervalMs,
    watchdogMs: DEFAULT_FLOOR_TIMING.watchdogMs,
    contentionWindowMs: DEFAULT_FLOOR_TIMING.contentionWindowMs,
    maxTalkMs: DEFAULT_FLOOR_TIMING.maxTalkMs,
  };

  let state = createInitialFloorState({
    roomId: config.roomId,
    localShortId: hexToBytes(config.localShortIdHex),
    localPriority,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    watchdogMs: config.watchdogMs,
    contentionWindowMs: config.contentionWindowMs,
    maxTalkMs: config.maxTalkMs,
  });
  if (initialLocalFloorSeq !== undefined) {
    state = { ...state, localFloorSeq: initialLocalFloorSeq & 0xffff };
  }

  // Track simulated per-peer floorSeq so we generate realistic bursts plus wraparound and stale cases
  const peerSeqs = new Map<string, number>();
  for (let i = 0; i < remotePeers.length; i += 1) {
    const startNearWrap = (seed + i) % 5 === 0;
    peerSeqs.set(remotePeers[i], startNearWrap ? 65534 : randInt(rng, 0, 5));
  }
  let packetSeqCounter = (seed % 7 === 0 ? 0xfffffffe : randInt(rng, 1, 100)) >>> 0;

  const isWrapTrace = initialLocalFloorSeq !== undefined;
  const stepCount = isWrapTrace
    ? randInt(rng, 12, 16)
    : randInt(rng, MIN_STEPS_PER_TRACE, MAX_STEPS_PER_TRACE);
  let nowMs = 1000;
  const steps: TraceStep[] = [];

  for (let s = 0; s < stepCount; s += 1) {
    // Advance time using boundary deltas or small steps
    const timeRoll = rng();
    if (timeRoll < 0.45) {
      nowMs += pick(rng, BOUNDARY_DELTAS);
    } else if (timeRoll < 0.85) {
      nowMs += randInt(rng, 1, 300);
    } else {
      nowMs += randInt(rng, 301, 2000);
    }

    const kindRoll = rng();
    let serializedEvent: SerializedFloorEvent;
    let runtimeEvent: FloorEvent;

    const pttDownThreshold = isWrapTrace ? 0.38 : 0.16;
    const pttUpThreshold = isWrapTrace ? 0.68 : 0.28;
    const tickThreshold = isWrapTrace ? 0.78 : 0.48;
    const rxFloorThreshold = isWrapTrace ? 0.92 : 0.8;

    if (kindRoll < pttDownThreshold) {
      // PTT_DOWN (with or without explicit priority)
      if (rng() < 0.5) {
        const p = pick(rng, PRIORITIES);
        serializedEvent = { type: 'PTT_DOWN', priority: p };
        runtimeEvent = { type: 'PTT_DOWN', priority: p };
      } else {
        serializedEvent = { type: 'PTT_DOWN' };
        runtimeEvent = { type: 'PTT_DOWN' };
      }
    } else if (kindRoll < pttUpThreshold) {
      serializedEvent = { type: 'PTT_UP' };
      runtimeEvent = { type: 'PTT_UP' };
    } else if (kindRoll < tickThreshold) {
      serializedEvent = { type: 'TICK' };
      runtimeEvent = { type: 'TICK' };
    } else if (kindRoll < rxFloorThreshold) {
      // RX_FLOOR
      const useOwnId = rng() < 0.08;
      const senderHex = useOwnId ? localShortIdHex : pick(rng, remotePeers);
      const wrongRoom = rng() < 0.08;
      const evRoomId = wrongRoom ? (roomId + 1) >>> 0 : roomId;
      const action = pick(rng, ACTIONS);
      const priority = pick(rng, PRIORITIES);

      const cur = peerSeqs.get(senderHex) ?? 1;
      const seqMode = rng();
      let floorSeq: number;
      if (seqMode < 0.4) {
        floorSeq = (cur + 1) & 0xffff;
        if (!useOwnId) {
          peerSeqs.set(senderHex, floorSeq);
        }
      } else if (seqMode < 0.72) {
        floorSeq = cur & 0xffff;
      } else if (seqMode < 0.9) {
        // Explicitly stale
        floorSeq = (cur - 1) & 0xffff;
      } else {
        // Explicit wrap boundary
        floorSeq = pick(rng, [0, 1, 65534, 65535]);
      }

      packetSeqCounter = (packetSeqCounter + 1) >>> 0;
      const seq = packetSeqCounter;

      serializedEvent = {
        type: 'RX_FLOOR',
        senderShortIdHex: senderHex,
        roomId: evRoomId,
        action,
        priority,
        floorSeq,
        seq,
      };
      runtimeEvent = {
        type: 'RX_FLOOR',
        packet: {
          type: PacketType.FLOOR,
          header: {
            flags: 0,
            senderShortId: hexToBytes(senderHex),
            roomId: evRoomId,
            keyEpoch: 0,
            sessionId: 1,
          },
          action,
          priority,
          floorSeq,
          seq,
        },
      };
    } else {
      // RX_VOICE (with or without floorSeq)
      const useOwnId = rng() < 0.08;
      const senderHex = useOwnId ? localShortIdHex : pick(rng, remotePeers);
      if (rng() < 0.5) {
        serializedEvent = { type: 'RX_VOICE', senderShortIdHex: senderHex };
        runtimeEvent = { type: 'RX_VOICE', senderShortId: hexToBytes(senderHex) };
      } else {
        const cur = peerSeqs.get(senderHex) ?? 1;
        const fSeq = rng() < 0.5 ? cur : rng() < 0.75 ? (cur + 1) & 0xffff : (cur - 1) & 0xffff;
        serializedEvent = { type: 'RX_VOICE', senderShortIdHex: senderHex, floorSeq: fSeq };
        runtimeEvent = {
          type: 'RX_VOICE',
          senderShortId: hexToBytes(senderHex),
          floorSeq: fSeq,
        };
      }
    }

    const transition = reduce(state, runtimeEvent, nowMs);
    state = transition.state;

    steps.push({
      atMs: nowMs,
      event: serializedEvent,
      expectState: serializeState(state),
      expectEffects: transition.effects.map(serializeEffect),
    });
  }

  return initialLocalFloorSeq !== undefined
    ? { seed, initialLocalFloorSeq, config, steps }
    : { seed, config, steps };
}

function generateAllTraces(): FloorTracesFile {
  const traces: FloorTrace[] = [];
  let totalSteps = 0;
  for (let seed = 1; seed <= STANDARD_TRACE_COUNT; seed += 1) {
    const trace = generateSingleTrace(seed);
    traces.push(trace);
    totalSteps += trace.steps.length;
  }
  for (let i = 0; i < WRAP_TRACE_COUNT; i += 1) {
    const seed = 301 + i;
    const initialLocalFloorSeq = 65526 + (i % 10);
    const trace = generateSingleTrace(seed, initialLocalFloorSeq);
    traces.push(trace);
    totalSteps += trace.steps.length;
  }

  return {
    _comment:
      'Golden differential-test traces dumped from the TypeScript floor reducer (src/core/floor) using a deterministic seeded PRNG (mulberry32): 270 standard traces + 40 local-floorSeq-wrap traces (initialLocalFloorSeq 65526..65535). Here TS is the oracle and native ports (Kotlin/Swift) are under test. Regenerate with UPDATE_FLOOR_TRACES=1.',
    traceCount: traces.length,
    totalSteps,
    traces,
  };
}

function serializeTracesJson(data: FloorTracesFile): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(data._comment)},`,
    `  "traceCount": ${data.traceCount},`,
    `  "totalSteps": ${data.totalSteps},`,
    '  "traces": [',
    ...data.traces.map(
      (trace, idx) => `    ${JSON.stringify(trace)}${idx < data.traces.length - 1 ? ',' : ''}`
    ),
    '  ]',
    '}',
    '',
  ];
  return lines.join('\n');
}

describe('spec/vectors/floor_traces.json (golden TS oracle traces)', () => {
  it('matches regenerated deterministic traces and stays within size budget', () => {
    const generated = generateAllTraces();
    const serialized = serializeTracesJson(generated);
    const encoded = new TextEncoder().encode(serialized);

    if (process.env.UPDATE_FLOOR_TRACES === '1') {
      fs.writeFileSync(TRACES_PATH, encoded);
    }

    expect(fs.existsSync(TRACES_PATH)).toBe(true);
    const committed = new TextDecoder().decode(fs.readFileSync(TRACES_PATH));
    expect(committed.replace(/\r\n/g, '\n')).toBe(serialized);

    expect(encoded.byteLength).toBeLessThan(MAX_FILE_BYTES);
    expect(generated.traceCount).toBe(TRACE_COUNT);
    expect(generated.totalSteps).toBeGreaterThanOrEqual(TRACE_COUNT * MIN_STEPS_PER_TRACE);

    // Verify required diversity: >= 2 localShortIds including first byte >= 0x80
    const localIds = new Set(generated.traces.map((t) => t.config.localShortIdHex));
    expect(localIds.size).toBeGreaterThanOrEqual(2);
    const hasHighByteLocal = [...localIds].some((hex) => parseInt(hex.slice(0, 2), 16) >= 0x80);
    expect(hasHighByteLocal).toBe(true);

    // Verify localFloorSeq 65535 -> 0 wrap actually happens inside wrap traces
    const wrapHits = generated.traces.filter((t) => {
      let prev = t.initialLocalFloorSeq ?? 0;
      for (const step of t.steps) {
        if (prev === 65535 && step.expectState.localFloorSeq === 0) {
          return true;
        }
        prev = step.expectState.localFloorSeq;
      }
      return false;
    });
    expect(wrapHits.length).toBeGreaterThanOrEqual(10);
  });
});
