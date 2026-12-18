import { sealPacket } from '../../../src/core/crypto';
import {
  VoiceEngine,
  FLOOR_SEQ_RESTART_GAP,
  type FloorSeqStore,
  type UdpTarget,
} from '../net/voiceEngine';
import {
  FloorAction,
  FloorPriority,
  openPacketForTest,
  PacketFlags,
  PacketType,
} from '../testing/voiceTestUtil';

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const A_ID = '0101010101010101';
const B_ID = '0202020202020202';

class MemSeqStore implements FloorSeqStore {
  public readonly data = new Map<string, number>();
  public load(id: string, room: number): number | null {
    return this.data.get(`${id}/${room}`) ?? null;
  }
  public save(id: string, room: number, seq: number): void {
    this.data.set(`${id}/${room}`, seq);
  }
}

/** Two engines on a fake LAN: whatever one sends, the other ingests at once. */
function pair(now: { t: number }) {
  const sent: { from: string; bytes: Uint8Array; to: UdpTarget }[] = [];
  const engines: Record<string, VoiceEngine> = {};
  const make = (id: string, store?: FloorSeqStore) => {
    const e = new VoiceEngine({
      nowMs: () => now.t,
      floorSeqStore: store,
      send: (bytes, to) => {
        sent.push({ from: id, bytes, to });
        engines[to.ip]?.ingest(bytes);
      },
    });
    e.setKeys([{ roomId: 1, keyEpoch: 4, key: KEY }]);
    engines[id] = e;
    return e;
  };
  const a = make(A_ID);
  const b = make(B_ID);
  a.setLocal(A_ID, FloorPriority.NORMAL);
  b.setLocal(B_ID, FloorPriority.NORMAL);
  a.setTargets(() => [{ ip: B_ID, port: 1 }]);
  b.setTargets(() => [{ ip: A_ID, port: 1 }]);
  return { a, b, sent, make };
}

describe('hub voice engine', () => {
  afterEach(() => jest.useRealTimers());

  it('talks: START x3, voice frames reach the listener in order, STOP x3 clears the talker', () => {
    const now = { t: 1_000 };
    const { a, b, sent } = pair(now);
    const heard: { seq: number; opus: number[]; holder: string }[] = [];
    b.onVoice((f) => heard.push({ seq: f.seq, opus: [...f.opus], holder: f.holderShortIdHex }));
    const events: string[] = [];
    a.onLocal((e) => events.push(e.type));

    a.pttDown(1);
    expect(events).toEqual(['talking']);
    expect(sent.filter((s) => s.from === A_ID)).toHaveLength(3); // START repeated, same bytes
    expect(new Set(sent.map((s) => Buffer.from(s.bytes).toString('hex'))).size).toBe(1);
    expect(b.list()).toEqual([
      expect.objectContaining({ roomId: 1, holderShortIdHex: A_ID, local: false }),
    ]);
    expect(a.list()).toEqual([expect.objectContaining({ holderShortIdHex: A_ID, local: true })]);

    expect(a.sendVoiceFrame(1, Uint8Array.of(0xf8, 1, 2))).toBe(true);
    expect(a.sendVoiceFrame(1, Uint8Array.of(0xf8, 3))).toBe(true);
    expect(a.sendVoiceFrame(2, Uint8Array.of(0xf8))).toBe(false); // not talking there
    expect(heard).toEqual([
      { seq: 0, opus: [0xf8, 1, 2], holder: A_ID },
      { seq: 1, opus: [0xf8, 3], holder: A_ID },
    ]);

    a.pttUp(1);
    expect(events).toEqual(['talking', 'stopped']);
    expect(b.list()).toEqual([]);
    expect(a.list()).toEqual([]);
    // START and STOP are sent 3x with the same bytes: the copies are dropped as replays.
    expect(b.stats().opened).toBe(4);
    expect(b.stats().dropped.REPLAY_DUPLICATE).toBe(4);
  });

  it('busy while a teammate holds the channel; heartbeats keep it; the watchdog frees it', () => {
    const now = { t: 1_000 };
    const { a, b } = pair(now);
    const bEvents: string[] = [];
    b.onLocal((e) => bEvents.push(e.type === 'busy' ? `busy:${e.holderShortIdHex}` : e.type));
    a.pttDown(1);
    now.t += 300; // past the contention window
    b.pttDown(1);
    expect(bEvents).toEqual([`busy:${A_ID}`]);

    // A keeps talking for 3 s: heartbeats every 500 ms hold the floor on B.
    for (let i = 0; i < 60; i += 1) {
      now.t += 50;
      a.tick();
      b.tick();
    }
    expect(b.list()[0]?.holderShortIdHex).toBe(A_ID);

    // A goes silent without STOP (crashed): B frees the channel after the 1.5 s watchdog.
    a.setTargets(() => []);
    for (let i = 0; i < 40; i += 1) {
      now.t += 50;
      a.tick();
      b.tick();
    }
    expect(b.list()).toEqual([]);
  });

  it('a higher priority START preempts the hub and tells the console', () => {
    const now = { t: 1_000 };
    const { a, b } = pair(now);
    b.setLocal(B_ID, FloorPriority.ADMIN);
    const aEvents: string[] = [];
    a.onLocal((e) => aEvents.push(e.type === 'lost' ? `lost:${e.winnerShortIdHex}` : e.type));
    a.pttDown(1);
    now.t += 1_000;
    b.pttDown(1);
    expect(aEvents).toEqual(['talking', `lost:${B_ID}`]);
    expect(a.isTalking(1)).toBe(false);
    expect(a.list()[0]).toEqual(expect.objectContaining({ holderShortIdHex: B_ID, local: false }));
  });

  it('drops packets it cannot open, replays, and voice from a non-holder', () => {
    const now = { t: 1_000 };
    const { b } = pair(now);
    const foreign = sealPacket(
      {
        type: PacketType.FLOOR,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: Buffer.from('0303030303030303', 'hex'),
          roomId: 1,
          keyEpoch: 4,
          sessionId: 5,
        },
        action: FloorAction.START,
        priority: 0,
        floorSeq: 1,
        seq: 0,
      },
      OTHER_KEY
    );
    b.ingest(foreign);
    expect(b.stats().dropped.AUTH_FAILED).toBe(1);
    const voice = sealPacket(
      {
        type: PacketType.VOICE,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: Buffer.from('0303030303030303', 'hex'),
          roomId: 1,
          keyEpoch: 4,
          sessionId: 5,
        },
        seq: 0,
        timestamp: 0,
        codec: 1,
        payload: Uint8Array.of(1),
      },
      KEY
    );
    const heard: number[] = [];
    b.onVoice((f) => heard.push(f.seq));
    b.ingest(voice); // late joiner: voice alone adopts the sender
    b.ingest(voice);
    expect(heard).toEqual([0]);
    expect(b.stats().dropped.REPLAY_DUPLICATE).toBe(1);
  });

  it('skips ahead of the saved floorSeq after a restart', () => {
    const now = { t: 1_000 };
    const store = new MemSeqStore();
    const { make } = pair(now);
    const first = make('0909090909090909', store);
    first.setLocal(A_ID, 0);
    const seqs: number[] = [];
    first.setTargets(() => [{ ip: 'x', port: 1 }]);
    first.pttDown(1);
    first.pttUp(1);
    first.pttDown(1);
    expect(store.load(A_ID, 1)).toBe(2);
    const again = new VoiceEngine({
      nowMs: () => now.t,
      floorSeqStore: store,
      send: (bytes) => {
        const res = openPacketForTest(bytes, KEY);
        if (res && res.type === PacketType.FLOOR) seqs.push(res.floorSeq);
      },
    });
    again.setKeys([{ roomId: 1, keyEpoch: 4, key: KEY }]);
    again.setLocal(A_ID, 0);
    again.setTargets(() => [{ ip: 'x', port: 1 }]);
    again.pttDown(1);
    expect(seqs[0]).toBe(2 + FLOOR_SEQ_RESTART_GAP + 1);
  });

  it('refuses to talk without a key for the channel', () => {
    const now = { t: 1_000 };
    const { a, sent } = pair(now);
    a.pttDown(9);
    expect(sent).toHaveLength(0);
    expect(a.stats().dropped.NO_ROOM_KEY).toBe(1);
  });

  it('taps fresh packets once (own and received) and drops its own packets coming back', () => {
    const now = { t: 1_000 };
    const { a, b, sent } = pair(now);
    const tapA: string[] = [];
    const tapB: string[] = [];
    a.onPacket((p) => tapA.push(`${p.type}:${p.source}`));
    b.onPacket((p) => tapB.push(`${p.type}:${p.source}`));
    a.pttDown(1);
    a.sendVoiceFrame(1, Uint8Array.of(0xf8));
    // A's START is tapped once although it goes out 3 times; B taps the first copy only.
    expect(tapA).toEqual([`${PacketType.FLOOR}:null`, `${PacketType.VOICE}:null`]);
    expect(tapB).toEqual([`${PacketType.FLOOR}:lan`, `${PacketType.VOICE}:lan`]);
    // The same START handed back to A over a bridge link is its own: dropped, not tapped.
    a.ingest(sent[0].bytes, 'hub-7');
    expect(a.stats().dropped.OWN_PACKET).toBe(1);
    expect(tapA).toHaveLength(2);
    // relayToLan sends sealed bytes unchanged to the LAN targets, without tapping them again.
    const before = sent.length;
    b.relayToLan(sent[0].bytes, 2);
    expect(sent.slice(before).map((s) => s.to.ip)).toEqual([A_ID, A_ID]);
    expect(tapB).toHaveLength(2);
  });
});
