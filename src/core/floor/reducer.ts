import {
  FloorAction,
  FloorPriority,
  SENDER_SHORT_ID_BYTES,
  bytesEqual,
  bytesToHex,
  compareBytes,
  isNewerU16,
  type FloorPacket,
  type FloorPriorityValue,
} from '../protocol';
import {
  DEFAULT_FLOOR_TIMING,
  DEFAULT_LOCAL_PRIORITY,
  FLOOR_HEARTBEAT_REPEAT,
  FLOOR_START_STOP_REPEAT,
  type FloorConfigInput,
  type FloorEffect,
  type FloorEvent,
  type FloorHolder,
  type FloorState,
  type FloorTransition,
  type PeerFloorSeqRecord,
} from './types';

export function createInitialFloorState(input: FloorConfigInput): FloorState {
  if (input.localShortId.length !== SENDER_SHORT_ID_BYTES) {
    throw new RangeError(
      `localShortId must be ${SENDER_SHORT_ID_BYTES} bytes, got ${input.localShortId.length}`
    );
  }

  return {
    status: 'IDLE',
    holder: null,
    localFloorSeq: 0,
    lastHeartbeatSentMs: null,
    peerLastFloorSeq: {},
    config: {
      roomId: input.roomId,
      localShortId: input.localShortId.slice(),
      localPriority: input.localPriority ?? DEFAULT_LOCAL_PRIORITY,
      heartbeatIntervalMs: input.heartbeatIntervalMs ?? DEFAULT_FLOOR_TIMING.heartbeatIntervalMs,
      watchdogMs: input.watchdogMs ?? DEFAULT_FLOOR_TIMING.watchdogMs,
      contentionWindowMs: input.contentionWindowMs ?? DEFAULT_FLOOR_TIMING.contentionWindowMs,
      maxTalkMs: input.maxTalkMs ?? DEFAULT_FLOOR_TIMING.maxTalkMs,
    },
  };
}

function nextLocalFloorSeq(current: number): number {
  return (current + 1) & 0xffff;
}

function isStaleFloorSeq(
  record: PeerFloorSeqRecord | undefined,
  incomingFloorSeq: number
): boolean {
  if (record === undefined) {
    return false;
  }
  const incoming = incomingFloorSeq & 0xffff;
  if (isNewerU16(incoming, record.floorSeq)) {
    return false;
  }
  if (incoming === record.floorSeq) {
    return record.ended;
  }
  return true;
}

function withPeerFloorSeq(
  peerLastFloorSeq: Readonly<Record<string, PeerFloorSeqRecord>>,
  shortIdHex: string,
  floorSeq: number,
  ended: boolean
): Readonly<Record<string, PeerFloorSeqRecord>> {
  return {
    ...peerLastFloorSeq,
    [shortIdHex]: { floorSeq: floorSeq & 0xffff, ended },
  };
}

function doesChallengerWin(
  currentHolder: FloorHolder,
  challengerShortId: Uint8Array,
  challengerPriority: FloorPriorityValue,
  nowMs: number,
  contentionWindowMs: number
): boolean {
  // Rule (d): Strictly higher priority always preempts, inside or outside contention window.
  if (challengerPriority > currentHolder.priority) {
    return true;
  }
  if (challengerPriority < currentHolder.priority) {
    return false;
  }
  // Rule (c) & (e): Equal priority only resolves inside contentionWindowMs; lower shortId wins.
  const withinWindow = nowMs - currentHolder.startedMs <= contentionWindowMs;
  if (!withinWindow) {
    return false;
  }
  return compareBytes(challengerShortId, currentHolder.shortId) < 0;
}

function handlePttDown(
  state: FloorState,
  priorityOverride: FloorPriorityValue | undefined,
  nowMs: number
): FloorTransition {
  const priority = priorityOverride ?? state.config.localPriority;

  if (state.status === 'TALKING') {
    return { state, effects: [] };
  }

  if (state.status === 'RECEIVING' && state.holder !== null) {
    // Rule (b): PTT_DOWN in RECEIVING -> EMIT_BUSY unless strictly higher priority preempts.
    if (priority <= state.holder.priority) {
      return {
        state,
        effects: [{ type: 'EMIT_BUSY', holder: state.holder.shortId.slice() }],
      };
    }

    const floorSeq = nextLocalFloorSeq(state.localFloorSeq);
    const localShortId = state.config.localShortId.slice();
    return {
      state: {
        ...state,
        status: 'TALKING',
        localFloorSeq: floorSeq,
        lastHeartbeatSentMs: nowMs,
        holder: {
          shortId: localShortId,
          priority,
          floorSeq,
          lastHeardMs: nowMs,
          startedMs: nowMs,
        },
      },
      effects: [
        { type: 'STOP_PLAYBACK' },
        {
          type: 'SEND_FLOOR',
          action: FloorAction.START,
          priority,
          floorSeq,
          repeat: FLOOR_START_STOP_REPEAT,
        },
        { type: 'START_CAPTURE' },
      ],
    };
  }

  // Rule (a): PTT_DOWN in IDLE -> TALKING immediately.
  const floorSeq = nextLocalFloorSeq(state.localFloorSeq);
  const localShortId = state.config.localShortId.slice();
  return {
    state: {
      ...state,
      status: 'TALKING',
      localFloorSeq: floorSeq,
      lastHeartbeatSentMs: nowMs,
      holder: {
        shortId: localShortId,
        priority,
        floorSeq,
        lastHeardMs: nowMs,
        startedMs: nowMs,
      },
    },
    effects: [
      {
        type: 'SEND_FLOOR',
        action: FloorAction.START,
        priority,
        floorSeq,
        repeat: FLOOR_START_STOP_REPEAT,
      },
      { type: 'START_CAPTURE' },
    ],
  };
}

function handlePttUp(state: FloorState): FloorTransition {
  if (state.status !== 'TALKING' || state.holder === null) {
    return { state, effects: [] };
  }

  const floorSeq = state.holder.floorSeq ?? state.localFloorSeq;
  return {
    state: {
      ...state,
      status: 'IDLE',
      holder: null,
      lastHeartbeatSentMs: null,
    },
    effects: [
      { type: 'STOP_CAPTURE' },
      {
        type: 'SEND_FLOOR',
        action: FloorAction.STOP,
        priority: state.holder.priority,
        floorSeq,
        repeat: FLOOR_START_STOP_REPEAT,
      },
      { type: 'EMIT_IDLE' },
    ],
  };
}

function handleTick(state: FloorState, nowMs: number): FloorTransition {
  if (state.status === 'IDLE' || state.holder === null) {
    return { state, effects: [] };
  }

  if (state.status === 'TALKING') {
    // Rule (g): TALKING longer than maxTalkMs -> forced STOP.
    if (nowMs - state.holder.startedMs >= state.config.maxTalkMs) {
      const floorSeq = state.holder.floorSeq ?? state.localFloorSeq;
      return {
        state: {
          ...state,
          status: 'IDLE',
          holder: null,
          lastHeartbeatSentMs: null,
        },
        effects: [
          { type: 'STOP_CAPTURE' },
          {
            type: 'SEND_FLOOR',
            action: FloorAction.STOP,
            priority: state.holder.priority,
            floorSeq,
            repeat: FLOOR_START_STOP_REPEAT,
          },
          { type: 'EMIT_IDLE' },
        ],
      };
    }

    // Rule (a): While TALKING send HEARTBEAT every heartbeatIntervalMs.
    const lastSent = state.lastHeartbeatSentMs ?? state.holder.startedMs;
    if (nowMs - lastSent >= state.config.heartbeatIntervalMs) {
      const floorSeq = state.holder.floorSeq ?? state.localFloorSeq;
      return {
        state: {
          ...state,
          lastHeartbeatSentMs: nowMs,
          holder: {
            ...state.holder,
            lastHeardMs: nowMs,
          },
        },
        effects: [
          {
            type: 'SEND_FLOOR',
            action: FloorAction.HEARTBEAT,
            priority: state.holder.priority,
            floorSeq,
            repeat: FLOOR_HEARTBEAT_REPEAT,
          },
        ],
      };
    }

    return { state, effects: [] };
  }

  // state.status === 'RECEIVING'
  // Rule (g): No heartbeat/voice for watchdogMs -> release to IDLE.
  if (nowMs - state.holder.lastHeardMs >= state.config.watchdogMs) {
    return {
      state: {
        ...state,
        status: 'IDLE',
        holder: null,
      },
      effects: [{ type: 'STOP_PLAYBACK' }, { type: 'EMIT_IDLE' }],
    };
  }

  return { state, effects: [] };
}

function handleRxFloorStart(
  state: FloorState,
  packet: FloorPacket,
  senderHex: string,
  nowMs: number
): FloorTransition {
  const senderShortId = packet.header.senderShortId.slice();

  if (state.status === 'IDLE' || state.holder === null) {
    return {
      state: {
        ...state,
        status: 'RECEIVING',
        lastHeartbeatSentMs: null,
        holder: {
          shortId: senderShortId,
          priority: packet.priority,
          floorSeq: packet.floorSeq,
          lastHeardMs: nowMs,
          startedMs: nowMs,
        },
        peerLastFloorSeq: withPeerFloorSeq(
          state.peerLastFloorSeq,
          senderHex,
          packet.floorSeq,
          false
        ),
      },
      effects: [{ type: 'START_PLAYBACK', holder: senderShortId.slice() }],
    };
  }

  // Same remote holder re-sending START (e.g. repeat: 3 duplicate, or newer burst after lost STOP).
  if (state.status === 'RECEIVING' && bytesEqual(state.holder.shortId, senderShortId)) {
    const isNewBurst =
      state.holder.floorSeq !== null && isNewerU16(packet.floorSeq, state.holder.floorSeq);
    return {
      state: {
        ...state,
        holder: {
          ...state.holder,
          priority: packet.priority,
          floorSeq: packet.floorSeq,
          lastHeardMs: nowMs,
          startedMs: isNewBurst ? nowMs : state.holder.startedMs,
        },
        peerLastFloorSeq: withPeerFloorSeq(
          state.peerLastFloorSeq,
          senderHex,
          packet.floorSeq,
          false
        ),
      },
      effects: [],
    };
  }

  // Contention (Rule c) or preemption (Rule d) against current holder (TALKING or RECEIVING).
  const challengerWins = doesChallengerWin(
    state.holder,
    senderShortId,
    packet.priority,
    nowMs,
    state.config.contentionWindowMs
  );

  if (!challengerWins) {
    return { state, effects: [] };
  }

  const nextState: FloorState = {
    ...state,
    status: 'RECEIVING',
    lastHeartbeatSentMs: null,
    holder: {
      shortId: senderShortId,
      priority: packet.priority,
      floorSeq: packet.floorSeq,
      lastHeardMs: nowMs,
      startedMs: nowMs,
    },
    peerLastFloorSeq: withPeerFloorSeq(state.peerLastFloorSeq, senderHex, packet.floorSeq, false),
  };

  if (state.status === 'TALKING') {
    const effects: FloorEffect[] = [
      { type: 'STOP_CAPTURE' },
      { type: 'EMIT_FLOOR_LOST', winner: senderShortId.slice() },
      { type: 'START_PLAYBACK', holder: senderShortId.slice() },
    ];
    return { state: nextState, effects };
  }

  return {
    state: nextState,
    effects: [{ type: 'STOP_PLAYBACK' }, { type: 'START_PLAYBACK', holder: senderShortId.slice() }],
  };
}

function handleRxFloorHeartbeat(
  state: FloorState,
  packet: FloorPacket,
  senderHex: string,
  nowMs: number
): FloorTransition {
  const senderShortId = packet.header.senderShortId.slice();

  // Rule (f): Unknown holder heard while IDLE -> adopt as RECEIVING (late joiner).
  if (state.status === 'IDLE' || state.holder === null) {
    return {
      state: {
        ...state,
        status: 'RECEIVING',
        lastHeartbeatSentMs: null,
        holder: {
          shortId: senderShortId,
          priority: packet.priority,
          floorSeq: packet.floorSeq,
          lastHeardMs: nowMs,
          startedMs: nowMs,
        },
        peerLastFloorSeq: withPeerFloorSeq(
          state.peerLastFloorSeq,
          senderHex,
          packet.floorSeq,
          false
        ),
      },
      effects: [{ type: 'START_PLAYBACK', holder: senderShortId.slice() }],
    };
  }

  // Rule (f): HEARTBEAT from current holder refreshes lastHeardMs (and upgrades unknown floorSeq).
  if (state.status === 'RECEIVING' && bytesEqual(state.holder.shortId, senderShortId)) {
    return {
      state: {
        ...state,
        holder: {
          ...state.holder,
          priority: packet.priority,
          floorSeq: packet.floorSeq,
          lastHeardMs: nowMs,
        },
        peerLastFloorSeq: withPeerFloorSeq(
          state.peerLastFloorSeq,
          senderHex,
          packet.floorSeq,
          false
        ),
      },
      effects: [],
    };
  }

  return { state, effects: [] };
}

function handleRxFloorStop(
  state: FloorState,
  packet: FloorPacket,
  senderHex: string
): FloorTransition {
  // Rule (h): STOP from a non-holder is ignored.
  if (
    state.status !== 'RECEIVING' ||
    state.holder === null ||
    !bytesEqual(state.holder.shortId, packet.header.senderShortId)
  ) {
    return { state, effects: [] };
  }

  // Rule (h): STOP from current holder -> release to IDLE and mark burst ended.
  return {
    state: {
      ...state,
      status: 'IDLE',
      holder: null,
      peerLastFloorSeq: withPeerFloorSeq(state.peerLastFloorSeq, senderHex, packet.floorSeq, true),
    },
    effects: [{ type: 'STOP_PLAYBACK' }, { type: 'EMIT_IDLE' }],
  };
}

function handleRxFloor(state: FloorState, packet: FloorPacket, nowMs: number): FloorTransition {
  // Room isolation: floor reducer is per room.
  if (packet.header.roomId !== state.config.roomId) {
    return { state, effects: [] };
  }

  // Rule (h): Packets from our own shortId are ignored.
  if (bytesEqual(packet.header.senderShortId, state.config.localShortId)) {
    return { state, effects: [] };
  }

  // Rule (h): Packets with a stale floorSeq are ignored.
  const senderHex = bytesToHex(packet.header.senderShortId);
  if (isStaleFloorSeq(state.peerLastFloorSeq[senderHex], packet.floorSeq)) {
    return { state, effects: [] };
  }

  switch (packet.action) {
    case FloorAction.START:
      return handleRxFloorStart(state, packet, senderHex, nowMs);
    case FloorAction.HEARTBEAT:
      return handleRxFloorHeartbeat(state, packet, senderHex, nowMs);
    case FloorAction.STOP:
      return handleRxFloorStop(state, packet, senderHex);
  }
}

function handleRxVoice(
  state: FloorState,
  senderShortId: Uint8Array,
  floorSeq: number | undefined,
  nowMs: number
): FloorTransition {
  // Rule (h): Packets from our own shortId are ignored.
  if (bytesEqual(senderShortId, state.config.localShortId)) {
    return { state, effects: [] };
  }

  const senderHex = bytesToHex(senderShortId);
  if (floorSeq !== undefined && isStaleFloorSeq(state.peerLastFloorSeq[senderHex], floorSeq)) {
    return { state, effects: [] };
  }

  // Rule (f): Unknown holder heard while IDLE -> adopt as RECEIVING (late joiner).
  if (state.status === 'IDLE' || state.holder === null) {
    // Prevent ghost-holder re-adoption: if this peer's last known burst ended via explicit STOP
    // and RX_VOICE carries no newer floorSeq, ignore the delayed voice packet.
    if (floorSeq === undefined && state.peerLastFloorSeq[senderHex]?.ended === true) {
      return { state, effects: [] };
    }

    const holderId = senderShortId.slice();
    const nextPeerSeq =
      floorSeq !== undefined
        ? withPeerFloorSeq(state.peerLastFloorSeq, senderHex, floorSeq, false)
        : state.peerLastFloorSeq;

    return {
      state: {
        ...state,
        status: 'RECEIVING',
        lastHeartbeatSentMs: null,
        holder: {
          shortId: holderId,
          priority: FloorPriority.NORMAL,
          floorSeq: floorSeq !== undefined ? floorSeq & 0xffff : null,
          lastHeardMs: nowMs,
          startedMs: nowMs,
        },
        peerLastFloorSeq: nextPeerSeq,
      },
      effects: [{ type: 'START_PLAYBACK', holder: holderId.slice() }],
    };
  }

  // Rule (f): RX_VOICE from current holder refreshes lastHeardMs.
  if (state.status === 'RECEIVING' && bytesEqual(state.holder.shortId, senderShortId)) {
    const nextPeerSeq =
      floorSeq !== undefined
        ? withPeerFloorSeq(state.peerLastFloorSeq, senderHex, floorSeq, false)
        : state.peerLastFloorSeq;

    return {
      state: {
        ...state,
        holder: {
          ...state.holder,
          floorSeq: floorSeq !== undefined ? floorSeq & 0xffff : state.holder.floorSeq,
          lastHeardMs: nowMs,
        },
        peerLastFloorSeq: nextPeerSeq,
      },
      effects: [],
    };
  }

  return { state, effects: [] };
}

/**
 * Pure per-room floor-control state machine reducer.
 * No timers, no Date.now(), no I/O — time is injected via `nowMs` and driven by `TICK`.
 */
export function reduce(state: FloorState, event: FloorEvent, nowMs: number): FloorTransition {
  switch (event.type) {
    case 'PTT_DOWN':
      return handlePttDown(state, event.priority, nowMs);
    case 'PTT_UP':
      return handlePttUp(state);
    case 'TICK':
      return handleTick(state, nowMs);
    case 'RX_FLOOR':
      return handleRxFloor(state, event.packet, nowMs);
    case 'RX_VOICE':
      return handleRxVoice(state, event.senderShortId, event.floorSeq, nowMs);
  }
}
