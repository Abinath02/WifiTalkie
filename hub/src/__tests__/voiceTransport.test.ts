import { X509Certificate, createPublicKey } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

import { makeSelfSignedCert } from '../http/selfCert';
import { MSG_RX_VOICE, MSG_TX_VOICE, VoiceSocket } from '../http/voiceSocket';
import { acceptKey, acceptUpgrade, type WsConnection } from '../http/websocket';
import { VoiceEngine } from '../net/voiceEngine';

/** Masked client frame (RFC 6455 5.3). */
function clientFrame(op: number, payload: Uint8Array, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  const head =
    payload.length < 126
      ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | payload.length])
      : Buffer.from([
          (fin ? 0x80 : 0) | op,
          0x80 | 126,
          payload.length >> 8,
          payload.length & 0xff,
        ]);
  return Buffer.concat([head, mask, masked]);
}

/** Parses unmasked server frames from a byte stream. */
function serverFrames(buf: Buffer): { op: number; payload: Buffer }[] {
  const out: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    let len = buf[off + 1] & 0x7f;
    let p = off + 2;
    if (len === 126) {
      len = buf.readUInt16BE(off + 2);
      p = off + 4;
    }
    if (p + len > buf.length) break;
    out.push({ op: buf[off] & 0x0f, payload: buf.subarray(p, p + len) });
    off = p + len;
  }
  return out;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('console voice transport', () => {
  let server: Server;
  let port: number;
  let conns: WsConnection[];
  const sockets: Socket[] = [];

  beforeEach(async () => {
    conns = [];
    server = createServer();
    server.on('upgrade', (req, socket) => {
      const ws = acceptUpgrade(req, socket);
      if (ws) conns.push(ws);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });

  afterEach(() => {
    for (const s of sockets.splice(0)) s.destroy();
    server.close();
  });

  async function open(): Promise<{ sock: Socket; got: () => Buffer }> {
    const sock = netConnect(port, '127.0.0.1');
    sockets.push(sock);
    let data = Buffer.alloc(0);
    sock.on('data', (d: Buffer) => {
      data = Buffer.concat([data, d]);
    });
    await new Promise((r) => sock.once('connect', r));
    sock.write(
      'GET /api/voice HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
    );
    await wait(50);
    const text = data.toString('latin1');
    expect(text).toContain('101 Switching Protocols');
    expect(text).toContain(`Sec-WebSocket-Accept: ${acceptKey('dGhlIHNhbXBsZSBub25jZQ==')}`);
    const headEnd = data.indexOf('\r\n\r\n') + 4;
    return { sock, got: () => data.subarray(headEnd) };
  }

  it('uses the RFC 6455 accept key', () => {
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('reads masked and fragmented messages, answers ping, and sends frames', async () => {
    const { sock, got } = await open();
    const texts: string[] = [];
    const bins: number[][] = [];
    conns[0].on({ onText: (t) => texts.push(t), onBinary: (b) => bins.push([...b]) });
    sock.write(clientFrame(0x1, Buffer.from('hel'), false));
    sock.write(clientFrame(0x0, Buffer.from('lo'), true));
    sock.write(clientFrame(0x2, Uint8Array.of(1, 2, 3)));
    sock.write(clientFrame(0x9, Buffer.from('p')));
    conns[0].sendBinary(new Uint8Array(300).fill(5));
    await wait(50);
    expect(texts).toEqual(['hello']);
    expect(bins).toEqual([[1, 2, 3]]);
    const frames = serverFrames(got());
    expect(frames.map((f) => f.op).sort((x, y) => x - y)).toEqual([0x2, 0xa]);
    expect(frames.find((f) => f.op === 0x2)!.payload.length).toBe(300);
    expect(frames.find((f) => f.op === 0xa)!.payload.toString()).toBe('p');
  });

  it('closes on an unmasked frame', async () => {
    const { sock } = await open();
    let closed = false;
    conns[0].on({ onClose: () => (closed = true) });
    sock.write(Buffer.from([0x81, 0x01, 0x41]));
    await wait(50);
    expect(closed).toBe(true);
  });

  it('routes console PTT and voice through the engine, and teammate voice to listeners', async () => {
    const sentByHub: Uint8Array[] = [];
    const engine = new VoiceEngine({ send: (b) => sentByHub.push(b) });
    engine.setKeys([{ roomId: 1, keyEpoch: 0, key: new Uint8Array(32).fill(3) }]);
    engine.setLocal('0a0a0a0a0a0a0a0a', 0);
    engine.setTargets(() => [{ ip: '10.0.0.5', port: 50005 }]);
    const voice = new VoiceSocket({ engine, nameOf: (id) => `name-${id.slice(0, 4)}` });
    const { sock, got } = await open();
    voice.attach(conns[0]);
    sock.write(clientFrame(0x1, Buffer.from(JSON.stringify({ t: 'ptt', room: 1, down: true }))));
    await wait(30);
    expect(engine.isTalking(1)).toBe(true);
    sock.write(clientFrame(0x2, Uint8Array.of(MSG_TX_VOICE, 1, 0xf8, 0xff)));
    await wait(30);
    expect(engine.stats().txVoice).toBe(1);
    // A second console cannot take the same channel.
    const other = await open();
    voice.attach(conns[1]);
    other.sock.write(
      clientFrame(0x1, Buffer.from(JSON.stringify({ t: 'ptt', room: 1, down: true })))
    );
    await wait(30);
    const otherMsgs = serverFrames(other.got()).map((f) => JSON.parse(f.payload.toString()));
    expect(otherMsgs).toEqual([{ t: 'floor', ev: 'busy', room: 1, who: 'another console' }]);
    // Disconnecting the talker releases the floor (STOP goes out).
    sock.destroy();
    await wait(50);
    expect(engine.isTalking(1)).toBe(false);
    const msgs = serverFrames(got()).map((f) => JSON.parse(f.payload.toString()));
    expect(msgs[0]).toEqual({ t: 'floor', ev: 'talking', room: 1 });
    expect(sentByHub.length).toBe(3 + 1 + 3);

    // Teammate voice goes only to consoles listening on that channel.
    other.sock.write(clientFrame(0x1, Buffer.from(JSON.stringify({ t: 'listen', room: 1 }))));
    await wait(30);
    (engine as unknown as { voiceListeners: Set<(f: unknown) => void> }).voiceListeners.forEach(
      (l) =>
        l({
          roomId: 1,
          holderShortIdHex: '0b0b0b0b0b0b0b0b',
          seq: 7,
          timestamp: 0,
          opus: Uint8Array.of(9),
        })
    );
    await wait(30);
    const bin = serverFrames(other.got()).find((f) => f.op === 0x2)!;
    expect([...bin.payload]).toEqual([
      MSG_RX_VOICE,
      1,
      0,
      0,
      0,
      7,
      11,
      11,
      11,
      11,
      11,
      11,
      11,
      11,
      9,
    ]);
    voice.close();
  });
});

describe('self-signed console certificate', () => {
  it('is a valid v3 certificate for the hub IP, signed by its own key', () => {
    const cert = makeSelfSignedCert(['192.168.1.20']);
    const x = new X509Certificate(cert.certPem);
    expect(x.subject).toBe('CN=WifiTalkie Hub');
    expect(x.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(x.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(x.checkHost('localhost')).toBe('localhost');
    expect(x.checkIP('10.0.0.1')).toBeUndefined();
    expect(x.verify(createPublicKey(cert.keyPem))).toBe(true);
    expect(x.fingerprint256).toBe(cert.fingerprint);
    expect(new Date(x.validTo).getTime()).toBeGreaterThan(Date.now() + 700 * 86400_000);
  });

  it('serves TLS that a client trusting it accepts for 127.0.0.1', async () => {
    const cert = makeSelfSignedCert(['10.1.2.3']);
    const srv = createTlsServer({ key: cert.keyPem, cert: cert.certPem }, (_req, res) =>
      res.end('ok')
    );
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const p = (srv.address() as { port: number }).port;
    try {
      const authorized = await new Promise<boolean>((resolve, reject) => {
        const s = tlsConnect({ host: '127.0.0.1', port: p, ca: cert.certPem }, () => {
          resolve(s.authorized);
          s.destroy();
        });
        s.on('error', reject);
      });
      expect(authorized).toBe(true);
    } finally {
      srv.close();
    }
  });
});
