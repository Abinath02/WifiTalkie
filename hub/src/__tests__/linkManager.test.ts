import { connect as tcpConnect } from 'node:net';

import { SecureChannel } from '../../../src/core/session/channel';
import { SESSION_FRAME_HEADER_SIZE } from '../../../src/core/session/types';
import { LinkManager, type LinkEvent } from '../net/linkManager';

function waitFor<T>(fn: () => T | undefined | null | false, ms = 4000): Promise<T> {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const v = fn();
      if (v) return resolve(v as T);
      if (Date.now() - t0 > ms) return reject(new Error('timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function rig(keepaliveIdleMs?: number) {
  const events: LinkEvent[] = [];
  const mgr = new LinkManager({ onEvent: (e) => events.push(e), keepaliveIdleMs });
  return { mgr, events };
}

const K1 = new Uint8Array(32).fill(1);
const K2 = new Uint8Array(32).fill(2);
const PEER_A = 'aa'.repeat(32);
const PEER_B = 'bb'.repeat(32);
const HS1 = Uint8Array.from([16, 1, 0, 0, 0, 97, ...new Array(97).fill(1)]);

async function establish(a: ReturnType<typeof rig>, b: ReturnType<typeof rig>, port: number) {
  const res = a.mgr.connect('127.0.0.1', port, PEER_B);
  if (!res.ok) throw new Error(res.reason);
  await waitFor(() => a.events.find((e) => e.type === 'linkOpened' && e.linkId === res.linkId));
  const opened = await waitFor(() =>
    [...b.events].reverse().find((e) => e.type === 'linkOpened' && e.role === 'responder')
  );
  const bLinkId = opened.linkId;
  // Handshake frames are relayed byte-exact.
  expect(a.mgr.sendHandshakeFrame(res.linkId, HS1)).toEqual({ ok: true });
  const hs = await waitFor(() =>
    b.events.find((e) => e.type === 'linkHandshakeFrame' && e.linkId === bLinkId)
  );
  expect(hs.type === 'linkHandshakeFrame' && Array.from(hs.frame)).toEqual(Array.from(HS1));
  expect(a.mgr.setSessionKeys(res.linkId, 'initiator', K1, K2, PEER_B)).toEqual({ ok: true });
  expect(b.mgr.setSessionKeys(bLinkId, 'responder', K2, K1, PEER_A)).toEqual({ ok: true });
  return { aLinkId: res.linkId, bLinkId };
}

/** A bare socket on the other end of an established link; counts the keepalive pings it gets. */
async function rawPeer(a: ReturnType<typeof rig>, port: number, answerPings: boolean) {
  const chan = new SecureChannel({ sendKey: K2, recvKey: K1 });
  const got = { pings: 0, messages: 0 };
  const sock = tcpConnect(port, '127.0.0.1');
  sock.on('error', () => undefined);
  let rx = Buffer.alloc(0);
  sock.on('data', (chunk: Buffer) => {
    rx = Buffer.concat([rx, chunk]);
    while (rx.length >= SESSION_FRAME_HEADER_SIZE) {
      const total = SESSION_FRAME_HEADER_SIZE + rx.readUInt32BE(2);
      if (rx.length < total) return;
      const res = chan.open(new Uint8Array(rx.subarray(0, total)));
      rx = rx.subarray(total);
      if (!res.ok || !res.message) throw new Error('raw peer could not open a record');
      if (res.message[0] === 0x01) got.messages += 1;
      if (res.message[0] !== 0x00) continue;
      got.pings += 1;
      if (!answerPings) continue;
      const pong = chan.seal(Uint8Array.of(0x02));
      if (pong.ok) for (const f of pong.frames) sock.write(f);
    }
  });
  const opened = await waitFor(() => a.events.find((e) => e.type === 'linkOpened'));
  expect(a.mgr.setSessionKeys(opened.linkId, 'responder', K1, K2, PEER_B)).toEqual({ ok: true });
  return { linkId: opened.linkId, got, sock };
}

describe('hub TCP link manager', () => {
  const rigs: ReturnType<typeof rig>[] = [];
  afterEach(() => {
    for (const r of rigs.splice(0)) r.mgr.stop();
  });

  it('relays handshake frames, then carries small and fragmented app messages both ways', async () => {
    const a = rig();
    const b = rig();
    rigs.push(a, b);
    await a.mgr.start(0, '127.0.0.1');
    const port = await b.mgr.start(0, '127.0.0.1');
    const { aLinkId, bLinkId } = await establish(a, b, port);

    expect(a.mgr.sendMessage(aLinkId, Uint8Array.of(2, 1, 2, 3))).toEqual({ ok: true });
    const big = new Uint8Array(40_000).map((_, i) => i % 251);
    expect(b.mgr.sendMessage(bLinkId, big)).toEqual({ ok: true });
    const small = await waitFor(() => b.events.find((e) => e.type === 'linkMessage'));
    expect(small.type === 'linkMessage' && Array.from(small.message)).toEqual([2, 1, 2, 3]);
    const got = await waitFor(() => a.events.find((e) => e.type === 'linkMessage'));
    expect(got.type === 'linkMessage' && got.message.length).toBe(40_000);
    expect(got.type === 'linkMessage' && got.message[39_999]).toBe(39_999 % 251);
    expect(a.mgr.sendMessage(aLinkId, new Uint8Array(65_536))).toEqual({
      ok: false,
      reason: 'MESSAGE_TOO_LARGE',
    });
    expect(a.mgr.establishedPeers().has(PEER_B)).toBe(true);
  });

  it('answers keepalive pings and closes a link whose peer goes silent', async () => {
    const a = rig(150);
    const b = rig();
    rigs.push(a, b);
    await a.mgr.start(0, '127.0.0.1');
    const port = await b.mgr.start(0, '127.0.0.1');
    await establish(a, b, port);
    // a pings after 150 ms idle; b pongs, so a stays up past one idle period.
    await new Promise((r) => setTimeout(r, 1_300));
    expect(a.events.some((e) => e.type === 'linkClosed')).toBe(false);
    b.mgr.stop();
    await waitFor(() => a.events.find((e) => e.type === 'linkClosed'), 4000);
  });

  it('keeps a healthy link up when only this side sends', async () => {
    const a = rig(400);
    const b = rig(400);
    rigs.push(a, b);
    await a.mgr.start(0, '127.0.0.1');
    const port = await b.mgr.start(0, '127.0.0.1');
    const { aLinkId } = await establish(a, b, port);
    // Far more than one message per idle period, for five periods; b never sends a message.
    for (let i = 0; i < 20; i++) {
      a.mgr.sendMessage(aLinkId, Uint8Array.of(2, i));
      await new Promise((r) => setTimeout(r, 100));
    }
    expect([...a.events, ...b.events].filter((e) => e.type === 'linkClosed')).toEqual([]);
    await waitFor(() => b.events.filter((e) => e.type === 'linkMessage').length === 20);
  });

  it('pings a silent peer once while sending, then closes the link', async () => {
    const a = rig(400);
    rigs.push(a);
    const port = await a.mgr.start(0, '127.0.0.1');
    const peer = await rawPeer(a, port, false);
    const sender = setInterval(() => a.mgr.sendMessage(peer.linkId, Uint8Array.of(2)), 50);
    const closed = await waitFor(() => a.events.find((e) => e.type === 'linkClosed'));
    clearInterval(sender);
    expect(closed.type === 'linkClosed' && closed.reason).toBe('KEEPALIVE_TIMEOUT');
    await waitFor(() => peer.sock.destroyed);
    expect(peer.got.messages).toBeGreaterThan(0);
    expect(peer.got.pings).toBe(1);
  });

  it('pings an idle link at most once per idle period', async () => {
    const a = rig(200);
    rigs.push(a);
    const port = await a.mgr.start(0, '127.0.0.1');
    const t0 = Date.now();
    const peer = await rawPeer(a, port, true);
    await new Promise((r) => setTimeout(r, 1_500));
    const pings = peer.got.pings;
    expect(pings).toBeGreaterThan(1);
    expect(pings).toBeLessThanOrEqual((Date.now() - t0) / 200);
    peer.sock.destroy();
  });

  it('a newer established link for the same peer replaces the older one', async () => {
    const a = rig();
    const b = rig();
    rigs.push(a, b);
    await a.mgr.start(0, '127.0.0.1');
    const port = await b.mgr.start(0, '127.0.0.1');
    const first = await establish(a, b, port);
    a.events.length = 0;
    b.events.length = 0;
    await establish(a, b, port);
    const closed = await waitFor(() =>
      b.events.find((e) => e.type === 'linkClosed' && e.linkId === first.bLinkId)
    );
    expect(closed.type === 'linkClosed' && closed.reason).toBe('REPLACED_BY_NEWER_LINK');
    expect(b.mgr.stats().establishedLinks).toBe(1);
  });

  it('closes on a garbage frame', async () => {
    const a = rig();
    rigs.push(a);
    const port = await a.mgr.start(0, '127.0.0.1');
    const sock = tcpConnect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    sock.write(Buffer.from([99, 9, 0, 0, 0, 0]));
    const closed = await waitFor(() => a.events.find((e) => e.type === 'linkClosed'));
    expect(closed.type === 'linkClosed' && closed.reason).toBe('INVALID_FRAME');
    sock.destroy();
  });
});
