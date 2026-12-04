import {
  FloorAction,
  FloorPriority,
  PacketType,
  bytesEqual,
  hexToBytes,
  type FloorActionValue,
  type FloorPacket,
  type FloorPriorityValue,
} from '../../protocol';
import { createInitialFloorState, reduce } from '../index';

const PEER_A = hexToBytes('000000000000000a');
const PEER_B = hexToBytes('000000000000000b');
const PEER_C = hexToBytes('000000000000000c');
const ROOM_ID = 42;

function makeFloorPacket(
  senderShortId: Uint8Array,
  action: FloorActionValue,
  opts?: {
    priority?: FloorPriorityValue;
    floorSeq?: number;
    seq?: number;
    roomId?: number;
  }
): FloorPacket {
  return {
    type: PacketType.FLOOR,
    header: {
      flags: 0,
      senderShortId,
      roomId: opts?.roomId ?? ROOM_ID,
      keyEpoch: 0,
      sessionId: 1,
    },
    action,
    priority: opts?.priority ?? FloorPriority.NORMAL,
    floorSeq: opts?.floorSeq ?? 1,
    seq: opts?.seq ?? 1,
  };
}

describe('core/floor state machine', () => {
  it('rule (a): PTT_DOWN -> TALKING, periodic heartbeats every 500ms, PTT_UP -> IDLE', () => {
    let state = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });

    let res = reduce(state, { type: 'PTT_DOWN' }, 1000);
    state = res.state;
    expect(state.status).toBe('TALKING');
    expect(state.holder?.floorSeq).toBe(1);
    expect(res.effects).toEqual([
      {
        type: 'SEND_FLOOR',
        action: FloorAction.START,
        priority: FloorPriority.NORMAL,
        floorSeq: 1,
        repeat: 3,
      },
      { type: 'START_CAPTURE' },
    ]);

    // Before 500ms -> no heartbeat
    res = reduce(state, { type: 'TICK' }, 1499);
    state = res.state;
    expect(res.effects).toEqual([]);

    // At 500ms -> heartbeat repeat: 1
    res = reduce(state, { type: 'TICK' }, 1500);
    state = res.state;
    expect(res.effects).toEqual([
      {
        type: 'SEND_FLOOR',
        action: FloorAction.HEARTBEAT,
        priority: FloorPriority.NORMAL,
        floorSeq: 1,
        repeat: 1,
      },
    ]);

    // At 1000ms -> second heartbeat
    res = reduce(state, { type: 'TICK' }, 2000);
    state = res.state;
    expect(res.effects).toHaveLength(1);
    expect(res.effects[0]).toMatchObject({ type: 'SEND_FLOOR', action: FloorAction.HEARTBEAT });

    // PTT_UP -> STOP repeat: 3 and IDLE
    res = reduce(state, { type: 'PTT_UP' }, 2100);
    state = res.state;
    expect(state.status).toBe('IDLE');
    expect(state.holder).toBeNull();
    expect(res.effects).toEqual([
      { type: 'STOP_CAPTURE' },
      {
        type: 'SEND_FLOOR',
        action: FloorAction.STOP,
        priority: FloorPriority.NORMAL,
        floorSeq: 1,
        repeat: 3,
      },
      { type: 'EMIT_IDLE' },
    ]);

    // Second burst increments local floorSeq to 2
    res = reduce(state, { type: 'PTT_DOWN' }, 2500);
    expect(res.state.holder?.floorSeq).toBe(2);
  });

  it('rule (b): PTT_DOWN in RECEIVING emits EMIT_BUSY unless local priority is strictly higher', () => {
    let state = createInitialFloorState({
      roomId: ROOM_ID,
      localShortId: PEER_B,
      localPriority: FloorPriority.SUPERVISOR,
    });

    state = reduce(
      state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_A, FloorAction.START, { priority: FloorPriority.SUPERVISOR }),
      },
      100
    ).state;
    expect(state.status).toBe('RECEIVING');

    // Equal priority -> EMIT_BUSY, no capture
    const busyRes = reduce(state, { type: 'PTT_DOWN' }, 200);
    expect(busyRes.state.status).toBe('RECEIVING');
    expect(busyRes.effects).toEqual([{ type: 'EMIT_BUSY', holder: PEER_A }]);

    // Strictly higher priority (ADMIN > SUPERVISOR) -> preempts immediately
    const preemptRes = reduce(state, { type: 'PTT_DOWN', priority: FloorPriority.ADMIN }, 250);
    expect(preemptRes.state.status).toBe('TALKING');
    expect(preemptRes.state.holder?.priority).toBe(FloorPriority.ADMIN);
    expect(preemptRes.effects).toEqual([
      { type: 'STOP_PLAYBACK' },
      {
        type: 'SEND_FLOOR',
        action: FloorAction.START,
        priority: FloorPriority.ADMIN,
        floorSeq: 1,
        repeat: 3,
      },
      { type: 'START_CAPTURE' },
    ]);
  });

  it('rule (c): contention within contentionWindowMs converges to the SAME winner in both packet orders', () => {
    // Device A (lower shortId) and Device B (higher shortId) both press PTT at ~100ms
    const startA = makeFloorPacket(PEER_A, FloorAction.START, {
      priority: FloorPriority.NORMAL,
      floorSeq: 1,
    });
    const startB = makeFloorPacket(PEER_B, FloorAction.START, {
      priority: FloorPriority.NORMAL,
      floorSeq: 1,
    });

    // 1. Device A perspective: starts talking, then receives B's START inside 200ms window
    let stateA = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });
    stateA = reduce(stateA, { type: 'PTT_DOWN' }, 100).state;
    const resA = reduce(stateA, { type: 'RX_FLOOR', packet: startB }, 180);
    expect(resA.state.status).toBe('TALKING');
    expect(bytesEqual(resA.state.holder!.shortId, PEER_A)).toBe(true);
    expect(resA.effects).toEqual([]);

    // 2. Device B perspective: starts talking, then receives A's START inside 200ms window
    let stateB = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_B });
    stateB = reduce(stateB, { type: 'PTT_DOWN' }, 110).state;
    const resB = reduce(stateB, { type: 'RX_FLOOR', packet: startA }, 190);
    expect(resB.state.status).toBe('RECEIVING');
    expect(bytesEqual(resB.state.holder!.shortId, PEER_A)).toBe(true);
    expect(resB.effects).toEqual([
      { type: 'STOP_CAPTURE' },
      { type: 'EMIT_FLOOR_LOST', winner: PEER_A },
      { type: 'START_PLAYBACK', holder: PEER_A },
    ]);

    // 3. Observer C receiving A then B
    let obsAB = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_C });
    obsAB = reduce(obsAB, { type: 'RX_FLOOR', packet: startA }, 100).state;
    const obsAB2 = reduce(obsAB, { type: 'RX_FLOOR', packet: startB }, 250);
    expect(obsAB2.state.status).toBe('RECEIVING');
    expect(bytesEqual(obsAB2.state.holder!.shortId, PEER_A)).toBe(true);
    expect(obsAB2.effects).toEqual([]);

    // 4. Observer C receiving B then A -> must STILL converge to PEER_A
    let obsBA = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_C });
    obsBA = reduce(obsBA, { type: 'RX_FLOOR', packet: startB }, 100).state;
    const obsBA2 = reduce(obsBA, { type: 'RX_FLOOR', packet: startA }, 250);
    expect(obsBA2.state.status).toBe('RECEIVING');
    expect(bytesEqual(obsBA2.state.holder!.shortId, PEER_A)).toBe(true);
    expect(obsBA2.effects).toEqual([
      { type: 'STOP_PLAYBACK' },
      { type: 'START_PLAYBACK', holder: PEER_A },
    ]);
  });

  it('rule (d) & (e): strictly higher priority preempts outside window; equal priority outside window is ignored', () => {
    let state = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_B });
    state = reduce(state, { type: 'PTT_DOWN' }, 100).state;

    // Equal priority from lower shortId AFTER 200ms contention window -> ignored
    const afterWindowEqual = reduce(
      state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_A, FloorAction.START, { priority: FloorPriority.NORMAL }),
      },
      301
    );
    expect(afterWindowEqual.state.status).toBe('TALKING');
    expect(afterWindowEqual.effects).toEqual([]);

    // Strictly higher priority (EMERGENCY) AFTER window -> preempts
    const afterWindowEmergency = reduce(
      afterWindowEqual.state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_C, FloorAction.START, { priority: FloorPriority.EMERGENCY }),
      },
      500
    );
    expect(afterWindowEmergency.state.status).toBe('RECEIVING');
    expect(bytesEqual(afterWindowEmergency.state.holder!.shortId, PEER_C)).toBe(true);
    expect(afterWindowEmergency.effects).toEqual([
      { type: 'STOP_CAPTURE' },
      { type: 'EMIT_FLOOR_LOST', winner: PEER_C },
      { type: 'START_PLAYBACK', holder: PEER_C },
    ]);
  });

  it('rule (f) & (g): late joiner adopts on RX_VOICE/HEARTBEAT, voice refreshes watchdog, watchdog & maxTalk expire', () => {
    let state = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });

    // Late joiner via RX_VOICE while IDLE
    const joinRes = reduce(state, { type: 'RX_VOICE', senderShortId: PEER_B }, 1000);
    state = joinRes.state;
    expect(state.status).toBe('RECEIVING');
    expect(bytesEqual(state.holder!.shortId, PEER_B)).toBe(true);
    expect(state.holder?.floorSeq).toBeNull();
    expect(joinRes.effects).toEqual([{ type: 'START_PLAYBACK', holder: PEER_B }]);

    // RX_VOICE from holder refreshes lastHeardMs
    state = reduce(state, { type: 'RX_VOICE', senderShortId: PEER_B }, 2000).state;
    expect(state.holder?.lastHeardMs).toBe(2000);

    // Watchdog at 3499ms (1499ms elapsed) does NOT fire
    expect(reduce(state, { type: 'TICK' }, 3499).state.status).toBe('RECEIVING');

    // Watchdog at 3500ms (1500ms elapsed) releases to IDLE
    const wdRes = reduce(state, { type: 'TICK' }, 3500);
    expect(wdRes.state.status).toBe('IDLE');
    expect(wdRes.effects).toEqual([{ type: 'STOP_PLAYBACK' }, { type: 'EMIT_IDLE' }]);

    // maxTalkMs forced STOP while TALKING
    let talking = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });
    talking = reduce(talking, { type: 'PTT_DOWN' }, 1000).state;
    const forcedStop = reduce(talking, { type: 'TICK' }, 61000);
    expect(forcedStop.state.status).toBe('IDLE');
    expect(forcedStop.effects).toEqual([
      { type: 'STOP_CAPTURE' },
      {
        type: 'SEND_FLOOR',
        action: FloorAction.STOP,
        priority: FloorPriority.NORMAL,
        floorSeq: 1,
        repeat: 3,
      },
      { type: 'EMIT_IDLE' },
    ]);
  });

  it('rule (h): duplicate START (repeat:3) is idempotent; stale floorSeq, non-holder STOP, wrong room, and self packets are ignored', () => {
    let state = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });

    // Own shortId ignored
    expect(
      reduce(state, { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_A, FloorAction.START) }, 100)
        .state.status
    ).toBe('IDLE');
    expect(reduce(state, { type: 'RX_VOICE', senderShortId: PEER_A }, 100).state.status).toBe(
      'IDLE'
    );

    // Wrong roomId ignored
    expect(
      reduce(
        state,
        { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.START, { roomId: 999 }) },
        100
      ).state.status
    ).toBe('IDLE');

    // Repeat:3 duplicate STARTs from PEER_B -> first starts playback, 2nd & 3rd are idempotent
    const s1 = reduce(
      state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 10, seq: 1 }),
      },
      200
    );
    expect(s1.effects).toEqual([{ type: 'START_PLAYBACK', holder: PEER_B }]);

    const s2 = reduce(
      s1.state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 10, seq: 2 }),
      },
      210
    );
    expect(s2.effects).toEqual([]);
    expect(s2.state.holder?.startedMs).toBe(200);
    expect(s2.state.holder?.lastHeardMs).toBe(210);

    const s3 = reduce(
      s2.state,
      {
        type: 'RX_FLOOR',
        packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 10, seq: 3 }),
      },
      220
    );
    expect(s3.effects).toEqual([]);
    state = s3.state;

    // Non-holder STOP ignored
    const nonHolderStop = reduce(
      state,
      { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_C, FloorAction.STOP, { floorSeq: 10 }) },
      250
    );
    expect(nonHolderStop.state.status).toBe('RECEIVING');
    expect(nonHolderStop.effects).toEqual([]);

    // Holder STOP releases to IDLE
    const holderStop = reduce(
      state,
      { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.STOP, { floorSeq: 10 }) },
      300
    );
    expect(holderStop.state.status).toBe('IDLE');
    expect(holderStop.effects).toEqual([{ type: 'STOP_PLAYBACK' }, { type: 'EMIT_IDLE' }]);
    state = holderStop.state;

    // Delayed duplicate START or older floorSeq from PEER_B is stale and ignored
    expect(
      reduce(
        state,
        { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 10 }) },
        310
      ).state.status
    ).toBe('IDLE');
    expect(
      reduce(
        state,
        { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 9 }) },
        320
      ).state.status
    ).toBe('IDLE');

    // Newer floorSeq (11) is accepted
    const newerBurst = reduce(
      state,
      { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 11 }) },
      330
    );
    expect(newerBurst.state.status).toBe('RECEIVING');
    expect(newerBurst.state.holder?.floorSeq).toBe(11);
  });

  it('ghost-holder prevention: delayed RX_VOICE without floorSeq after explicit STOP does not re-adopt peer', () => {
    let state = createInitialFloorState({ roomId: ROOM_ID, localShortId: PEER_A });

    // Peer B starts burst 1 then explicitly STOPs
    state = reduce(
      state,
      { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.START, { floorSeq: 1 }) },
      100
    ).state;
    expect(state.status).toBe('RECEIVING');

    state = reduce(
      state,
      { type: 'RX_FLOOR', packet: makeFloorPacket(PEER_B, FloorAction.STOP, { floorSeq: 1 }) },
      200
    ).state;
    expect(state.status).toBe('IDLE');

    // Delayed UDP voice frame (no floorSeq) from Peer B must NOT re-adopt Peer B
    const delayedVoice = reduce(state, { type: 'RX_VOICE', senderShortId: PEER_B }, 220);
    expect(delayedVoice.state.status).toBe('IDLE');
    expect(delayedVoice.state.holder).toBeNull();
    expect(delayedVoice.effects).toEqual([]);

    // Another unknown peer C can still be late-adopted via RX_VOICE
    const unknownVoice = reduce(
      delayedVoice.state,
      { type: 'RX_VOICE', senderShortId: PEER_C },
      240
    );
    expect(unknownVoice.state.status).toBe('RECEIVING');
    expect(bytesEqual(unknownVoice.state.holder!.shortId, PEER_C)).toBe(true);
  });
});
