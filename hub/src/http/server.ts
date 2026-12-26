/**
 * Web console server: static files + JSON API + Server-Sent Events, on 0.0.0.0 so phones and
 * laptops on the LAN can open it. Every API call except login needs a session cookie, which is
 * issued for the 6-digit pairing PIN printed in the hub terminal (new PIN each start).
 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { extname, join, normalize, sep } from 'node:path';

import { FILE_MAX_BYTES } from '../../../src/core/files';
import type { Hub, HubTopic } from '../hubApp';

import { isLocalAddress, LoginGuard } from './loginGuard';
import type { VoiceSocket } from './voiceSocket';
import { acceptUpgrade } from './websocket';

const MAX_BODY_BYTES = 16 * 1024;
const COOKIE = 'wt_hub';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const NOTIFY_COALESCE_MS = 250;

/** A new random PIN of `digits` digits (6 on a LAN; the hub uses 8 when reachable from outside). */
export function makePin(digits = 6): string {
  let pin = '';
  for (let i = 0; i < digits; i += 1) pin += String(randomInt(0, 10));
  return pin;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** The image types a console shows; everything else is only saved, never opened as a page. */
function imageType(b: Buffer): string | null {
  const at = (i: number, text: string) => b.toString('latin1', i, i + text.length) === text;
  if (at(0, '\xff\xd8\xff')) return 'image/jpeg';
  if (at(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (at(0, 'GIF8')) return 'image/gif';
  return at(0, 'RIFF') && at(8, 'WEBP') ? 'image/webp' : null;
}

function isTls(req: IncomingMessage): boolean {
  return (req.socket as { encrypted?: boolean }).encrypted === true;
}

export interface ConsoleServerOptions {
  hub: Hub;
  webDir: string;
  /** Extra static files, e.g. vendor/qrcode.js -> node_modules path. */
  vendor: Record<string, string>;
  pin?: string;
  /** Digits in a generated PIN (ignored when `pin` is given). Default 6. */
  pinDigits?: number;
  /** Console voice over `/api/voice` (WebSocket). */
  voice?: VoiceSocket;
  log: (msg: string) => void;
}

export class ConsoleServer {
  public readonly pin: string;
  /** Set once an HTTPS listener is up; the page points insecure visitors there for voice. */
  public httpsPort: number | null = null;
  private readonly opts: ConsoleServerOptions;
  private readonly sessions = new Map<string, number>();
  private readonly sse = new Set<ServerResponse>();
  private readonly guard: LoginGuard;
  private readonly servers: Server[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pending = new Set<HubTopic>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  public constructor(opts: ConsoleServerOptions, guard: LoginGuard = new LoginGuard()) {
    this.opts = opts;
    this.guard = guard;
    this.pin = opts.pin ?? makePin(opts.pinDigits ?? 6);
    opts.hub.subscribe((topic) => this.queueNotify(topic));
  }

  /** Serves the console on `port`; with `tls` as HTTPS (same sessions, API and voice). */
  public async listen(
    port: number,
    host = '0.0.0.0',
    tls?: { keyPem: string; certPem: string }
  ): Promise<number> {
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      this.handle(req, res).catch((err) => {
        this.opts.log(`http: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) this.json(res, 500, { error: 'Internal error' });
        else res.end();
      });
    };
    const server: Server = tls
      ? (createTlsServer({ key: tls.keyPem, cert: tls.certPem }, handler) as unknown as Server)
      : createServer(handler);
    server.on('upgrade', (req: IncomingMessage, socket: Duplex) => this.upgrade(req, socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.servers.push(server);
    const bound = server.address();
    if (tls && typeof bound === 'object' && bound) this.httpsPort = bound.port;
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        for (const res of this.sse) res.write(': ping\n\n');
      }, 25_000);
      this.pingTimer.unref();
    }
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : port;
  }

  public close(): void {
    for (const res of this.sse) res.end();
    this.sse.clear();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.opts.voice?.close();
    for (const s of this.servers) s.close();
    this.servers.length = 0;
  }

  private upgrade(req: IncomingMessage, socket: Duplex): void {
    socket.on('error', () => undefined);
    const path = new URL(req.url ?? '/', 'http://hub.local').pathname;
    const refuse = (status: string): void => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (path !== '/api/voice' || !this.opts.voice) return refuse('404 Not Found');
    // Browsers always send Origin on WebSocket requests; require it to be this console.
    if (!req.headers.origin || !this.sameOrigin(req)) return refuse('403 Forbidden');
    if (!this.authed(req)) return refuse('401 Unauthorized');
    const ws = acceptUpgrade(req, socket);
    if (ws) this.opts.voice.attach(ws);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://hub.local');
    const path = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!path.startsWith('/api/')) {
      this.serveStatic(path, res, req.headers.host ?? '');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST' && !this.sameOrigin(req)) {
      this.json(res, 403, { error: 'Cross-site request refused' });
      return;
    }
    if (path === '/api/login' && req.method === 'POST') return this.login(req, res);
    if (path === '/api/session') {
      this.json(res, 200, { authed: this.authed(req), httpsPort: this.httpsPort });
      return;
    }
    if (!this.authed(req)) {
      this.json(res, 401, { error: 'Enter the hub PIN' });
      return;
    }
    const hub = this.opts.hub;
    if (path === '/api/logout' && req.method === 'POST') {
      const sid = this.sessionId(req);
      if (sid) this.sessions.delete(sid);
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
      this.json(res, 200, { ok: true });
      return;
    }
    if (path === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      this.sse.add(res);
      req.on('close', () => this.sse.delete(res));
      return;
    }
    if (path === '/api/state' && req.method === 'GET') {
      this.json(res, 200, await hub.consoleState());
      return;
    }
    if (path === '/api/map' && req.method === 'GET') {
      this.json(res, 200, await hub.mapState());
      return;
    }
    if (path === '/api/chat' && req.method === 'GET') {
      const room = Number(url.searchParams.get('room'));
      if (!Number.isInteger(room) || room < 1 || room > 255)
        return this.json(res, 400, { error: 'Bad channel' });
      const messages = await hub.timeline(room, 100);
      if (messages === null) return this.json(res, 409, { error: 'Chat is not ready' });
      this.json(res, 200, { roomId: room, messages });
      return;
    }
    if (path === '/api/field' && req.method === 'GET') {
      this.json(res, 200, hub.fieldState());
      return;
    }
    if (path === '/api/file' && req.method === 'GET')
      return this.sendFile(url.searchParams.get('hash') ?? '', res);
    if (path === '/api/file' && req.method === 'POST') return this.takeFile(req, res);
    if (req.method !== 'POST') {
      this.json(res, 404, { error: 'Not found' });
      return;
    }
    const body = await this.readJson(req);
    if (body === null) return this.json(res, 400, { error: 'Bad request body' });
    const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : '');
    switch (path) {
      case '/api/chat': {
        const room = Number(body.roomId);
        if (!Number.isInteger(room) || room < 1 || room > 255)
          return this.json(res, 400, { error: 'Bad channel' });
        const r = await hub.sendText(room, str('text'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      case '/api/file/get': {
        const r = await hub.fetchFile(Number(body.roomId), str('hash'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      case '/api/field': {
        const r = await hub.fieldAction(body);
        return this.json(res, r.ok ? 200 : r.denied ? 403 : 400, r);
      }
      case '/api/join/preview': {
        const r = await hub.previewInvite(str('invite'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      case '/api/join/request': {
        const r = await hub.confirmAndRequest(str('name'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      case '/api/join/again': {
        const r = await hub.joinRequest(str('name'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      case '/api/join/welcome': {
        const r = await hub.acceptWelcome(str('welcome'));
        return this.json(res, r.ok ? 200 : 400, r);
      }
      default:
        return this.json(res, 404, { error: 'Not found' });
    }
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = req.socket.remoteAddress;
    const secure = isTls(req);
    // A PIN typed over plain HTTP from outside the LAN would cross the internet in clear text.
    if (!secure && !isLocalAddress(address)) {
      this.json(res, 403, {
        error: 'Use the https:// address to log in from outside the hub network.',
        httpsPort: this.httpsPort,
      });
      return;
    }
    const verdict = this.guard.check(address);
    if (!verdict.ok) {
      const secs = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
      res.setHeader('Retry-After', String(secs));
      const wait = secs > 90 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`;
      this.json(res, 429, {
        error:
          verdict.scope === 'hub'
            ? `Too many wrong PINs on this hub. Try again in ${wait}.`
            : `Too many tries. Try again in ${wait}.`,
      });
      return;
    }
    const body = await this.readJson(req);
    const pin = body && typeof body.pin === 'string' ? body.pin.trim() : '';
    const width = Math.max(this.pin.length, 6);
    const a = Buffer.from(pin.padEnd(width, ' ').slice(0, width));
    const b = Buffer.from(this.pin.padEnd(width, ' '));
    const ok = pin.length === this.pin.length && timingSafeEqual(a, b);
    if (!ok) {
      const r = this.guard.fail(address);
      this.opts.log(
        `console: wrong PIN from ${address ?? 'unknown'}` +
          (r.lockedForMs
            ? ` - ${r.totalFails} wrong so far, login locked for ${Math.round(r.lockedForMs / 60_000)} min (the laptop itself can still log in)`
            : '')
      );
      this.json(res, 401, { error: 'Wrong PIN' });
      return;
    }
    const sid = randomBytes(32).toString('hex');
    this.sessions.set(sid, Date.now() + SESSION_TTL_MS);
    this.opts.log(`console: logged in from ${address ?? 'unknown'}`);
    res.setHeader(
      'Set-Cookie',
      `${COOKIE}=${sid}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
    );
    this.json(res, 200, { ok: true });
  }

  private sessionId(req: IncomingMessage): string | null {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === COOKIE && v && /^[0-9a-f]{64}$/.test(v)) return v;
    }
    return null;
  }

  private authed(req: IncomingMessage): boolean {
    const sid = this.sessionId(req);
    if (!sid) return false;
    const exp = this.sessions.get(sid);
    if (exp === undefined) return false;
    if (exp < Date.now()) {
      this.sessions.delete(sid);
      return false;
    }
    return true;
  }

  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // non-browser clients; the cookie is SameSite=Strict anyway
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  /** A photo or file (ADR-069). It comes from a teammate, so a browser must never run it. */
  private sendFile(hash: string, res: ServerResponse): void {
    const bytes = this.opts.hub.files.readAll(hash);
    if (bytes === null) return this.json(res, 404, { error: 'That file is not on this hub.' });
    const image = imageType(bytes);
    res.writeHead(200, {
      'Content-Type': image ?? 'application/octet-stream',
      'Content-Length': bytes.length,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': image === null ? 'attachment' : 'inline',
    });
    res.end(bytes);
  }

  private async takeFile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const meta = req.headers['x-file-meta'];
    const bytes = typeof meta === 'string' ? await this.readBody(req, FILE_MAX_BYTES) : null;
    if (typeof meta !== 'string' || bytes === null)
      return this.json(res, 400, { error: 'Bad request body' });
    const r = await this.opts.hub.sendFile(meta, bytes);
    this.json(res, r.ok ? 200 : 400, r);
  }

  /** Null when the body is larger than `max`. */
  private async readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > max) return null;
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    if (!(req.headers['content-type'] ?? '').includes('application/json')) return null;
    const bytes = await this.readBody(req, MAX_BODY_BYTES);
    if (bytes === null) return null;
    try {
      const v: unknown = JSON.parse(bytes.toString('utf8'));
      return v !== null && typeof v === 'object' && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private serveStatic(path: string, res: ServerResponse, host: string): void {
    const rel = path === '/' ? 'index.html' : path.slice(1);
    let file: string | null = null;
    if (Object.hasOwn(this.opts.vendor, rel)) file = this.opts.vendor[rel];
    else {
      const full = normalize(join(this.opts.webDir, rel));
      if (full.startsWith(normalize(this.opts.webDir) + sep) && existsSync(full)) file = full;
    }
    const type = file ? MIME[extname(file)] : undefined;
    if (!file || !type) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    // Older browsers do not count ws:/wss: as 'self', so name this host's sockets explicitly.
    const sockets = /^[\w.:[\]-]+$/.test(host) ? ` ws://${host} wss://${host}` : '';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': `default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; style-src 'self'; script-src 'self'; connect-src 'self'${sockets}; frame-ancestors 'none'`,
    });
    res.end(readFileSync(file));
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private queueNotify(topic: HubTopic): void {
    this.pending.add(topic);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const topics = [...this.pending];
      this.pending.clear();
      for (const res of this.sse) for (const t of topics) res.write(`event: ${t}\ndata: {}\n\n`);
    }, NOTIFY_COALESCE_MS);
  }
}
