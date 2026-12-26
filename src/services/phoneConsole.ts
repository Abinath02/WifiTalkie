/**
 * Phone hub mode, console half (ADR-053): the phone serves the laptop hub's web console on the
 * site Wi-Fi. The native server owns access (PIN, guess limit, sessions, HTTPS, voice); this
 * service answers the logged-in API calls it forwards (state, map, chat, files, field) from the app's own
 * services through the shared ConsoleData, and hints open consoles to refresh.
 */
import { bytesToUtf8Strict, utf8ToBytes } from '../core/crypto/primitives';
import type { SecretStore } from '../core/identity';

import type { ConsoleData, ConsoleTopic } from './consoleData';
import type { ConsoleEventPayload, ConsoleInfo, ConsoleNative } from './engine';

export const PHONE_CONSOLE_STORE_KEY = 'phoneConsole.v1';
export const PHONE_CONSOLE_PORT = 7400;

export interface PhoneConsoleState {
  /** Switched on in Settings (kept across restarts). */
  enabled: boolean;
  running: boolean;
  ip: string | null;
  httpPort: number | null;
  httpsPort: number | null;
  /** Why it is not running while enabled (NO_WIFI, ENGINE_NOT_RUNNING, PORT_IN_USE, ...). */
  problem: string | null;
}

export interface PhoneConsoleDeps {
  native: ConsoleNative;
  data: ConsoleData;
  store: SecretStore;
  /** Teammate names by short id, for "busy: <name>" voice notices. */
  names: () => Promise<Record<string, string>>;
}

type Reply = { status: number; body: unknown };

export class PhoneConsoleService {
  private readonly deps: PhoneConsoleDeps;
  private state: PhoneConsoleState = {
    enabled: false,
    running: false,
    ip: null,
    httpPort: null,
    httpsPort: null,
    problem: null,
  };
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private starting = false;

  public constructor(deps: PhoneConsoleDeps) {
    this.deps = deps;
  }

  /** Loads the saved switch and starts serving if it was on. Idempotent. */
  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.deps.native.subscribe((e) => this.onEvent(e));
    let on = false;
    try {
      const raw = await this.deps.store.get(PHONE_CONSOLE_STORE_KEY);
      on = raw ? bytesToUtf8Strict(raw) === '1' : false;
    } catch {
      on = false;
    }
    this.set({ enabled: on });
    if (on) await this.serve();
  }

  /** Switches the console on (serving now if the engine runs) and returns where and the PIN. */
  public async enable(): Promise<{ ok: true; info: ConsoleInfo } | { ok: false; reason: string }> {
    await this.deps.store.set(PHONE_CONSOLE_STORE_KEY, utf8ToBytes('1'));
    this.set({ enabled: true });
    return this.serve();
  }

  public async disable(): Promise<void> {
    await this.deps.store.delete(PHONE_CONSOLE_STORE_KEY);
    this.set({ enabled: false, problem: null });
    await this.deps.native.stop();
    this.set({ running: false, ip: null, httpPort: null, httpsPort: null });
  }

  /** Address and PIN while running (read on demand; never kept in app state). */
  public info(): ConsoleInfo | null {
    return this.state.running ? this.deps.native.info() : null;
  }

  /** The engine (re)started: serve again if switched on and not already up. */
  public engineRunning(): void {
    if (this.state.enabled && !this.state.running) void this.serve();
  }

  /** Something the console shows changed. */
  public notify(topic: ConsoleTopic): void {
    if (this.state.running) this.deps.native.notify(topic);
  }

  /** Members changed: refresh the names used in voice notices. */
  public async refreshNames(): Promise<void> {
    try {
      this.deps.native.setNames(await this.deps.names());
    } catch {
      // keep the old names
    }
  }

  public getState(): PhoneConsoleState {
    return this.state;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.started = false;
  }

  /** Answers one forwarded API call. Exposed for tests. */
  public async answer(req: {
    method: string;
    path: string;
    query: string;
    body: string | null;
  }): Promise<Reply> {
    const data = this.deps.data;
    if (req.method === 'GET' && req.path === '/api/state') {
      return { status: 200, body: await data.consoleState() };
    }
    if (req.method === 'GET' && req.path === '/api/map') {
      return { status: 200, body: await data.mapState() };
    }
    if (req.path === '/api/chat' && req.method === 'GET') {
      const room = Number(new URLSearchParamsLite(req.query).get('room'));
      if (!Number.isInteger(room) || room < 1 || room > 255) {
        return { status: 400, body: { error: 'Bad channel' } };
      }
      const messages = await data.timeline(room, 100);
      if (messages === null) return { status: 409, body: { error: 'Chat is not ready' } };
      return { status: 200, body: { roomId: room, messages } };
    }
    if (req.path === '/api/chat' && req.method === 'POST') {
      let body: { roomId?: unknown; text?: unknown };
      try {
        body = JSON.parse(req.body ?? '') as typeof body;
      } catch {
        return { status: 400, body: { error: 'Bad request body' } };
      }
      const room = Number(body?.roomId);
      if (!Number.isInteger(room) || room < 1 || room > 255) {
        return { status: 400, body: { error: 'Bad channel' } };
      }
      const r = await data.sendText(room, typeof body.text === 'string' ? body.text : '');
      return { status: r.ok ? 200 : 400, body: r };
    }
    if (req.method === 'POST' && (req.path === '/api/file' || req.path === '/api/file/get')) {
      let body: Record<string, unknown> | null;
      try {
        body = JSON.parse(req.body ?? '') as Record<string, unknown> | null;
      } catch {
        body = null;
      }
      const { hash, size, meta, roomId } = body ?? {};
      if (typeof hash !== 'string') return { status: 400, body: { error: 'Bad request body' } };
      // For an upload the native server has stored the bytes and says which ones.
      const r =
        req.path === '/api/file/get'
          ? await data.fetchFile(Number(roomId), hash)
          : await data.sendFile(String(meta), { hash, size: Number(size) });
      return { status: r.ok ? 200 : 400, body: r };
    }
    if (req.path === '/api/field' && req.method === 'GET') {
      return { status: 200, body: data.fieldState() };
    }
    if (req.path === '/api/field' && req.method === 'POST') {
      let body: unknown;
      try {
        body = JSON.parse(req.body ?? '');
      } catch {
        body = null;
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { status: 400, body: { error: 'Bad request body' } };
      }
      const r = await data.fieldAction(body as Record<string, unknown>);
      return { status: r.ok ? 200 : r.denied ? 403 : 400, body: r };
    }
    return { status: 404, body: { error: 'Not found' } };
  }

  private async serve(): Promise<{ ok: true; info: ConsoleInfo } | { ok: false; reason: string }> {
    if (this.starting) return { ok: false, reason: 'BUSY' };
    this.starting = true;
    try {
      const res = await this.deps.native.start(PHONE_CONSOLE_PORT);
      if (!res.ok) {
        this.set({ running: false, problem: res.reason });
        return res;
      }
      this.set({
        running: true,
        problem: null,
        ip: res.info.ip,
        httpPort: res.info.httpPort,
        httpsPort: res.info.httpsPort,
      });
      void this.refreshNames();
      return res;
    } finally {
      this.starting = false;
    }
  }

  private onEvent(e: ConsoleEventPayload): void {
    if (e.type === 'request') {
      void this.answer(e)
        .catch((): Reply => ({ status: 500, body: { error: 'Internal error' } }))
        .then((r) => this.deps.native.respond(e.id, r.status, JSON.stringify(r.body)));
      return;
    }
    this.set({
      running: e.running,
      ip: e.ip,
      httpPort: e.httpPort,
      httpsPort: e.httpsPort,
      problem: e.running ? null : this.state.enabled && e.wanted ? 'NO_WIFI' : null,
    });
  }

  private set(patch: Partial<PhoneConsoleState>): void {
    const next = { ...this.state, ...patch };
    const keys = Object.keys(next) as (keyof PhoneConsoleState)[];
    if (keys.every((k) => next[k] === this.state[k])) return;
    this.state = next;
    for (const l of this.listeners) l();
  }
}

/** `URLSearchParams.get` for a plain query string (Hermes has no full URLSearchParams). */
class URLSearchParamsLite {
  private readonly q: string;
  public constructor(q: string) {
    this.q = q;
  }
  public get(name: string): string | null {
    for (const part of this.q.split('&')) {
      const [k, v = ''] = part.split('=');
      try {
        if (decodeURIComponent(k) === name) return decodeURIComponent(v.replace(/\+/g, ' '));
      } catch {
        return null;
      }
    }
    return null;
  }
}
