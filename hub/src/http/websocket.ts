/**
 * Minimal RFC 6455 WebSocket server side (no extensions, no subprotocols): enough for the
 * console's voice channel. Client frames must be masked; messages are capped at MAX_MESSAGE.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_MESSAGE = 64 * 1024;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + GUID)
    .digest('base64');
}

export interface WsHandlers {
  onText?: (text: string) => void;
  onBinary?: (data: Uint8Array) => void;
  onClose?: () => void;
}

export class WsConnection {
  private readonly socket: Duplex;
  private buf: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOp = 0;
  private fragmentSize = 0;
  private closed = false;
  private handlers: WsHandlers = {};

  public constructor(socket: Duplex) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    // Upgraded HTTP sockets allow half-open: a client that goes away may only send FIN.
    socket.on('end', () => this.finish());
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }

  public on(handlers: WsHandlers): void {
    this.handlers = handlers;
  }

  public get isOpen(): boolean {
    return !this.closed;
  }

  /** Bytes waiting in the socket's send buffer (used to skip voice for a slow client). */
  public get buffered(): number {
    return this.socket.writableLength;
  }

  public sendText(text: string): void {
    this.sendFrame(OP_TEXT, Buffer.from(text, 'utf8'));
  }

  public sendBinary(data: Uint8Array): void {
    this.sendFrame(OP_BINARY, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  public close(code = 1000): void {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.sendFrame(OP_CLOSE, body);
    this.socket.end();
    this.finish();
  }

  private sendFrame(op: number, payload: Buffer): void {
    if (this.closed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.from([0x80 | op, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | op;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | op;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (!this.closed) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) return this.fail(1002); // RSV bits / unmasked
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.fail(1009);
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MESSAGE) return this.fail(1009);
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      this.onFrame(fin, op, payload);
    }
  }

  private onFrame(fin: boolean, op: number, payload: Buffer): void {
    if (op >= 0x8) {
      if (!fin || payload.length > 125) return this.fail(1002);
      if (op === OP_CLOSE) this.close(1000);
      else if (op === OP_PING) this.sendFrame(OP_PONG, payload);
      else if (op !== OP_PONG) this.fail(1002);
      return;
    }
    if (op === OP_CONT) {
      if (!this.fragmentOp) return this.fail(1002);
    } else {
      if (this.fragmentOp) return this.fail(1002);
      if (op !== OP_TEXT && op !== OP_BINARY) return this.fail(1003);
      this.fragmentOp = op;
    }
    this.fragmentSize += payload.length;
    if (this.fragmentSize > MAX_MESSAGE) return this.fail(1009);
    this.fragments.push(payload);
    if (!fin) return;
    const message = Buffer.concat(this.fragments);
    const kind = this.fragmentOp;
    this.fragments = [];
    this.fragmentOp = 0;
    this.fragmentSize = 0;
    try {
      if (kind === OP_TEXT) this.handlers.onText?.(message.toString('utf8'));
      else this.handlers.onBinary?.(new Uint8Array(message));
    } catch {
      // a bad message must not take the server down
    }
  }

  private fail(code: number): void {
    this.close(code);
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    try {
      this.handlers.onClose?.();
    } catch {
      // ignore
    }
  }
}

/** Completes the opening handshake; returns null (and answers 400) if the request is not one. */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex): WsConnection | null {
  const key = req.headers['sec-websocket-key'];
  const upgrade = (req.headers.upgrade ?? '').toLowerCase();
  if (
    req.method !== 'GET' ||
    upgrade !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    typeof key !== 'string' ||
    Buffer.from(key, 'base64').length !== 16
  ) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  return new WsConnection(socket);
}
