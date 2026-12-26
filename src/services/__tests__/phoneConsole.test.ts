import { base64UrlEncode, utf8ToBytes } from '../../core/crypto/primitives';
import { EMPTY_FIELD_STATUS } from '../../core/fields';
import { encodeFileText } from '../../core/files';
import type { PublicIdentityState, SecretStore } from '../../core/identity';
import type { PublicMember, PublicTimelineMessage } from '../chat';
import { ConsoleData, type ConsoleMessage, type ConsoleSource } from '../consoleData';
import type { ConsoleEventPayload, ConsoleInfo, ConsoleNative } from '../engine';
import { PHONE_CONSOLE_STORE_KEY, PhoneConsoleService } from '../phoneConsole';

const SELF = '01'.repeat(32);
const MATE = '0c'.repeat(32);
const FAR = 'fe'.repeat(32);
const HUB = 'ab'.repeat(32);

function memStore(): SecretStore & { data: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>();
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
  };
}

const member = (peerIdHex: string, name: string, isSelf = false): PublicMember =>
  ({ peerIdHex, shortIdHex: peerIdHex.slice(0, 16), name, role: 2, isSelf }) as PublicMember;

const msg = (text: string, isSelf: boolean, claimedAt: number): PublicTimelineMessage => ({
  roomId: 1,
  authorPeerId: isSelf ? SELF : MATE,
  authorName: isSelf ? null : 'Cmdr-1',
  isSelf,
  seq: claimedAt,
  claimedAt,
  text,
  entryHashPrefix: `h${claimedAt}`,
});

function source(over: Partial<ConsoleSource> = {}) {
  const sent: { roomId: number; text: string }[] = [];
  const pub = {
    status: 'member',
    teamId: 't',
    teamName: 'Alpha Team',
    fingerprint: 'FP',
    name: 'Unit-3',
    role: 2,
    rooms: [{ roomId: 1, epoch: 1 }],
    devicePeerId: SELF,
    deviceShortId: SELF.slice(0, 16),
  } as unknown as PublicIdentityState;
  const src: ConsoleSource = {
    kind: 'phone',
    selfLabel: 'Phone hub',
    identity: { getPublicState: async () => ({ ok: true, value: pub }) },
    chat: {
      timeline: async () => ({
        ok: true,
        value: { messages: [msg('later', false, 20), msg('first', true, 10)] },
      }),
      sendText: async (roomId, text) => {
        sent.push({ roomId, text });
        return roomId === 9
          ? { ok: false, error: { code: 'ROOM_UNKNOWN' } }
          : { ok: true, value: {} };
      },
    },
    members: () => [
      member(SELF, 'Unit-3', true),
      member(MATE, 'Cmdr-1'),
      member(FAR, 'Far-2'),
      member(HUB, 'Hub-B'),
    ],
    peers: () => [],
    talkers: () => [
      { roomId: 1, holderShortIdHex: MATE.slice(0, 16), local: false, priority: 0, sinceMs: 5 },
    ],
    bridges: () => [
      {
        peerIdHex: HUB,
        dialled: true,
        connected: true,
        remoteOnline: [FAR],
        udpIn: 0,
        udpOut: 0,
        syncs: 0,
      },
    ],
    remoteOnline: () => new Set([FAR]),
    sosAlerts: () => [],
    positions: () => [],
    field: {
      current: () => ({ status: EMPTY_FIELD_STATUS, members: [] }),
      actions: {
        startRollCall: async () => null,
        endRollCall: async () => null,
        startEvacuation: async () => null,
        endEvacuation: async () => null,
        checkIn: async () => null,
        reportDanger: async (what) => (what === '' ? 'Say what is dangerous.' : null),
        endDanger: async () => null,
        endTrip: async () => null,
        askJob: async () => null,
        moveJob: async () => null,
        closeHurt: async () => null,
        saveSupply: async () => null,
        removeSupply: async () => null,
        askForSupply: async () => null,
        report: async () => null,
      },
    },
    files: {
      status: () => null,
      stored: async () => false,
      mayAutoDownload: async () => true,
      fetch: async () => 'queued',
      sent: () => undefined,
    },
    net: () => ({ ip: '172.20.10.6', tcpPort: 50015, udpPort: 50005, links: 1 }),
    ...over,
  };
  return { src, sent };
}

class FakeNative implements ConsoleNative {
  public listener: ((e: ConsoleEventPayload) => void) | null = null;
  public responses: { id: number; status: number; body: string }[] = [];
  public notified: string[] = [];
  public names: Record<string, string>[] = [];
  public running = false;
  public startResult: { ok: true; info: ConsoleInfo } | { ok: false; reason: string } = {
    ok: true,
    info: { ip: '172.20.10.6', httpPort: 7400, httpsPort: 7401, pin: '424242', fingerprint: 'AA' },
  };
  async start() {
    this.running = this.startResult.ok;
    return this.startResult;
  }
  async stop() {
    this.running = false;
  }
  info() {
    return this.running && this.startResult.ok ? this.startResult.info : null;
  }
  respond(id: number, status: number, body: string) {
    this.responses.push({ id, status, body });
  }
  notify(topic: string) {
    this.notified.push(topic);
  }
  setNames(names: Record<string, string>) {
    this.names.push(names);
  }
  subscribe(l: (e: ConsoleEventPayload) => void) {
    this.listener = l;
    return () => {
      this.listener = null;
    };
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(store = memStore(), over: Partial<ConsoleSource> = {}) {
  const native = new FakeNative();
  const { src, sent } = source(over);
  const svc = new PhoneConsoleService({
    native,
    data: new ConsoleData(src),
    store,
    names: async () => ({ [MATE.slice(0, 16)]: 'Cmdr-1' }),
  });
  return { native, svc, sent, store };
}

describe('ConsoleData on a phone', () => {
  it('shows the hub link, the far site and the talker, labelled as a phone', async () => {
    const { src } = source();
    const state = await new ConsoleData(src).consoleState();
    expect(state.hub).toMatchObject({ kind: 'phone', name: 'Unit-3', status: 'member', links: 1 });
    const row = (id: string) => state.members.find((m) => m.peerIdHex === id);
    expect(row(HUB)?.statusText).toBe('Online · hub link');
    expect(row(FAR)?.statusText).toBe('Online via bridge');
    expect(row(MATE)?.talkingRoomId).toBe(1);
    expect(state.bridges).toEqual([
      { name: 'Hub-B', dialled: true, connected: true, remoteOnline: 1 },
    ]);
    expect(state.talkers).toEqual([
      { roomId: 1, name: 'Cmdr-1', shortId: MATE.slice(0, 8), sinceMs: 5 },
    ]);
  });

  it('labels own messages and keeps them in time order', async () => {
    const { src } = source();
    const msgs = await new ConsoleData(src).timeline(1);
    expect(msgs?.map((m) => [m.text, m.author])).toEqual([
      ['first', 'Phone hub'],
      ['later', 'Cmdr-1'],
    ]);
  });
});

describe('PhoneConsoleService', () => {
  it('answers the console API from the app services', async () => {
    const t = setup();
    expect(
      (await t.svc.answer({ method: 'GET', path: '/api/state', query: '', body: null })).status
    ).toBe(200);
    const chat = await t.svc.answer({
      method: 'GET',
      path: '/api/chat',
      query: 'room=1',
      body: null,
    });
    expect(chat.status).toBe(200);
    expect((chat.body as { messages: unknown[] }).messages).toHaveLength(2);
    expect(
      (await t.svc.answer({ method: 'GET', path: '/api/chat', query: 'room=x', body: null })).status
    ).toBe(400);
    const post = await t.svc.answer({
      method: 'POST',
      path: '/api/chat',
      query: '',
      body: JSON.stringify({ roomId: 1, text: '  hello  ' }),
    });
    expect(post).toEqual({ status: 200, body: { ok: true } });
    expect(t.sent).toEqual([{ roomId: 1, text: 'hello' }]);
    const noKey = await t.svc.answer({
      method: 'POST',
      path: '/api/chat',
      query: '',
      body: JSON.stringify({ roomId: 9, text: 'x' }),
    });
    expect(noKey).toEqual({
      status: 400,
      body: { ok: false, error: 'The phone hub has no key for that channel.' },
    });
    expect(
      (await t.svc.answer({ method: 'POST', path: '/api/chat', query: '', body: '{' })).status
    ).toBe(400);
    expect(
      (await t.svc.answer({ method: 'GET', path: '/api/join/preview', query: '', body: null }))
        .status
    ).toBe(404);
  });

  it('serves the site board and its buttons', async () => {
    const t = setup();
    const field = (method: string, body: string | null) =>
      t.svc.answer({ method, path: '/api/field', query: '', body });
    expect(await field('GET', null)).toMatchObject({ status: 200, body: { attention: [] } });
    const danger = { do: 'danger', what: 'Fire', place: '', level: 'stop' };
    expect(await field('POST', JSON.stringify(danger))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await field('POST', JSON.stringify({ ...danger, what: '' }))).status).toBe(400);
    expect((await field('POST', JSON.stringify({ do: 'roll' }))).status).toBe(403);
    for (const bad of ['', '[]', 'null', '7', '{'])
      expect((await field('POST', bad)).status).toBe(400);
  });

  it('sends an uploaded file and fetches a missing one', async () => {
    const hash = 'a'.repeat(64);
    const ref = { kind: 'photo' as const, name: 'p.jpg', mime: 'image/jpeg', width: 4, height: 3 };
    const theirs = encodeFileText({ ...ref, hash, size: 9 }, 'Crack');
    const fetched: unknown[] = [];
    const stored: string[] = [];
    const texts: string[] = [];
    const base = source().src;
    const t = setup(undefined, {
      chat: {
        sendText: async (_room, text) => {
          texts.push(text);
          return { ok: true, value: {} };
        },
        timeline: async () => ({ ok: true, value: { messages: [msg(theirs, false, 5)] } }),
      },
      files: {
        ...base.files,
        fetch: async (r, author) => void fetched.push([r.hash, r.size, author]),
        sent: (h) => void stored.push(h),
      },
    });
    const post = (path: string, body: unknown) =>
      t.svc.answer({ method: 'POST', path, query: '', body: JSON.stringify(body) });

    const chat = await t.svc.answer({
      method: 'GET',
      path: '/api/chat',
      query: 'room=1',
      body: null,
    });
    expect((chat.body as { messages: ConsoleMessage[] }).messages[0]).toMatchObject({
      kind: 'file',
      file: { kind: 'photo', hash, name: 'p.jpg', caption: 'Crack', action: 'download' },
    });
    expect((await post('/api/file/get', { roomId: 1, hash })).status).toBe(200);
    expect(fetched).toEqual([[hash, 9, MATE]]);
    expect((await post('/api/file/get', { roomId: 1, hash: 'b'.repeat(64) })).status).toBe(400);
    expect((await post('/api/file/get', null)).status).toBe(400);
    expect(fetched).toHaveLength(1);

    const meta = base64UrlEncode(
      utf8ToBytes(JSON.stringify({ roomId: 1, ...ref, caption: 'Look' }))
    );
    expect((await post('/api/file', { hash, size: 9, meta })).status).toBe(200);
    expect(texts).toEqual([encodeFileText({ ...ref, hash, size: 9 }, 'Look')]);
    expect(stored).toEqual([hash]);
    expect((await post('/api/file', { hash, size: 9, meta: 'x' })).status).toBe(400);
    expect((await post('/api/file', { hash: 'x', size: 9, meta })).status).toBe(400);
    expect(texts).toHaveLength(1);
  });

  it('answers forwarded requests by id through native', async () => {
    const t = setup();
    await t.svc.start();
    t.native.listener?.({
      type: 'request',
      id: 7,
      method: 'GET',
      path: '/api/map',
      query: '',
      body: null,
    });
    await flush();
    await flush();
    expect(t.native.responses).toHaveLength(1);
    expect(t.native.responses[0]).toMatchObject({ id: 7, status: 200 });
    expect(JSON.parse(t.native.responses[0].body)).toEqual({ positions: [], pins: [] });
  });

  it('remembers the switch, serves again after a restart and keeps the PIN out of state', async () => {
    const store = memStore();
    const t = setup(store);
    await t.svc.start();
    expect(t.svc.getState().enabled).toBe(false);
    const res = await t.svc.enable();
    expect(res.ok).toBe(true);
    expect(store.data.has(PHONE_CONSOLE_STORE_KEY)).toBe(true);
    expect(t.svc.getState()).toEqual({
      enabled: true,
      running: true,
      ip: '172.20.10.6',
      httpPort: 7400,
      httpsPort: 7401,
      problem: null,
    });
    expect(JSON.stringify(t.svc.getState())).not.toContain('424242');
    expect(t.svc.info()?.pin).toBe('424242');
    await flush();
    expect(t.native.names.at(-1)).toEqual({ [MATE.slice(0, 16)]: 'Cmdr-1' });
    t.svc.notify('chat');
    expect(t.native.notified).toEqual(['chat']);

    // App restart: the saved switch starts it again.
    const again = setup(store);
    await again.svc.start();
    expect(again.svc.getState().running).toBe(true);

    await t.svc.disable();
    expect(store.data.has(PHONE_CONSOLE_STORE_KEY)).toBe(false);
    expect(t.svc.getState().running).toBe(false);
    t.svc.notify('chat');
    expect(t.native.notified).toEqual(['chat']);
  });

  it('waits for the engine, then serves when it runs', async () => {
    const t = setup();
    t.native.startResult = { ok: false, reason: 'ENGINE_NOT_RUNNING' };
    await t.svc.start();
    const res = await t.svc.enable();
    expect(res).toEqual({ ok: false, reason: 'ENGINE_NOT_RUNNING' });
    expect(t.svc.getState()).toMatchObject({
      enabled: true,
      running: false,
      problem: 'ENGINE_NOT_RUNNING',
    });
    t.native.startResult = {
      ok: true,
      info: { ip: '10.0.0.5', httpPort: 7400, httpsPort: null, pin: '111111', fingerprint: null },
    };
    t.svc.engineRunning();
    await flush();
    expect(t.svc.getState()).toMatchObject({ running: true, ip: '10.0.0.5', problem: null });
    // Wi-Fi drops: native says it stopped but is still wanted.
    t.native.listener?.({
      type: 'state',
      running: false,
      wanted: true,
      ip: null,
      httpPort: null,
      httpsPort: null,
    });
    expect(t.svc.getState()).toMatchObject({ running: false, problem: 'NO_WIFI' });
  });
});
