import { sealPacket } from '../../../src/core/crypto';
import {
  FloorAction,
  FloorPriority,
  PacketFlags,
  PacketType,
  type FloorPacket,
} from '../../../src/core/protocol';
import { FloorWatch, TALK_HOLD_MS } from '../net/floorWatch';

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const SENDER = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

function floor(action: number, seq: number, key = KEY): Uint8Array {
  const packet: FloorPacket = {
    type: PacketType.FLOOR,
    header: {
      flags: PacketFlags.SECURE,
      senderShortId: SENDER,
      roomId: 2,
      keyEpoch: 3,
      sessionId: 42,
    },
    action: action as FloorPacket['action'],
    priority: FloorPriority.SUPERVISOR,
    floorSeq: 5,
    seq,
  };
  return sealPacket(packet, key);
}

describe('hub floor watch', () => {
  it('shows a talker from START until STOP, and ignores packets it cannot open', () => {
    let now = 10_000;
    const fw = new FloorWatch(() => now);
    fw.setKeys([{ roomId: 2, keyEpoch: 3, key: KEY }]);
    const changes: number[] = [];
    fw.onChange((t) => changes.push(t.length));

    fw.ingest(floor(FloorAction.START, 1, OTHER_KEY));
    expect(fw.list()).toEqual([]);
    expect(fw.stats().dropped.AUTH_FAILED).toBe(1);

    fw.ingest(floor(FloorAction.START, 2));
    expect(fw.list()).toEqual([
      {
        roomId: 2,
        holderShortIdHex: '0102030405060708',
        priority: FloorPriority.SUPERVISOR,
        sinceMs: 10_000,
        lastMs: 10_000,
      },
    ]);
    fw.ingest(floor(FloorAction.START, 2)); // replay
    expect(fw.stats().dropped.REPLAY_DUPLICATE).toBe(1);

    now += 1_000;
    fw.ingest(floor(FloorAction.HEARTBEAT, 3));
    expect(fw.list()[0].lastMs).toBe(11_000);
    fw.ingest(floor(FloorAction.STOP, 4));
    expect(fw.list()).toEqual([]);
    expect(changes).toEqual([1, 0]);
  });

  it(`drops a talker ${TALK_HOLD_MS} ms after its last packet`, () => {
    jest.useFakeTimers();
    try {
      let now = 0;
      const fw = new FloorWatch(() => now);
      fw.setKeys([{ roomId: 2, keyEpoch: 3, key: KEY }]);
      // start() binds a socket; drive expiry through the private timer by faking it instead.
      fw.ingest(floor(FloorAction.START, 1));
      now = TALK_HOLD_MS + 1;
      (fw as unknown as { expire: () => void }).expire();
      expect(fw.list()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});
