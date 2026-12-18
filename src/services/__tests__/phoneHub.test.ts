import type { SecretStore } from '../../core/identity';
import { HUB_CHANNEL, type BridgeLinkApi, type BridgeTarget } from '../hubBridge';
import type { LinkLifecycleEvent } from '../link';
import { bridgedMembers, HUB_BRIDGE_STORE_KEY, PhoneHubService } from '../phoneHub';

const HUB = 'ab'.repeat(32);
const SELF = '01'.repeat(32);
const LAN_MATE = '0c'.repeat(32);
const FAR_MATE = 'fe'.repeat(32);
const CODE = `${HUB}@hub.example.org:50015`;

/** A LinkService stand-in: records sends and dials, lets the test drive lifecycle and messages. */
class FakeLink implements BridgeLinkApi {
  public sent: { linkId: string; channel: number; body: Uint8Array }[] = [];
  public dials: string[] = [];
  public links: { linkId: string; peerIdHex: string }[] = [];
  private readonly channel = new Set<
    (id: string, body: Uint8Array, peerIdHex: string | null) => void
  >();
  private readonly lifecycle = new Set<(e: LinkLifecycleEvent) => void>();

  subscribeChannel(
    _c: number,
    l: (id: string, body: Uint8Array, peerIdHex: string | null) => void
  ): () => void {
    this.channel.add(l);
    return () => this.channel.delete(l);
  }
  subscribeLifecycle(l: (e: LinkLifecycleEvent) => void): () => void {
    this.lifecycle.add(l);
    return () => this.lifecycle.delete(l);
  }
  async sendChannelMessage(linkId: string, channel: number, body: Uint8Array) {
    this.sent.push({ linkId, channel, body: Uint8Array.from(body) });
    return { ok: true };
  }
  getEstablishedLinks() {
    return [...this.links];
  }
  async connectPeer(peerIdHex: string) {
    this.dials.push(peerIdHex);
    return { ok: true };
  }
  establish(linkId: string, peerIdHex: string) {
    this.links.push({ linkId, peerIdHex });
    for (const l of this.lifecycle)
      l({ type: 'established', linkId, peerIdHex, role: 'initiator' });
  }
  close(linkId: string) {
    this.links = this.links.filter((l) => l.linkId !== linkId);
    for (const l of this.lifecycle) l({ type: 'closed', linkId, peerIdHex: null, reason: 'GONE' });
  }
  receive(linkId: string, body: number[]) {
    for (const l of this.channel) l(linkId, Uint8Array.from(body), null);
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await Promise.resolve();
}

function memStore(): SecretStore & { data: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>();
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
  };
}

function setup(store = memStore()) {
  const link = new FakeLink();
  const staticPeers: BridgeTarget[][] = [];
  const hubLinks: string[][] = [];
  const syncs: string[] = [];
  let logListener: (() => void) | null = null;
  const svc = new PhoneHubService({
    link,
    store,
    sync: {
      subscribeLogChanged: (l) => {
        logListener = l;
        return () => undefined;
      },
      requestSync: async (id) => void syncs.push(id),
    },
    native: {
      setStaticPeers: async (p) => (staticPeers.push(p), true),
      setHubLinks: async (ids) => (hubLinks.push(ids), true),
    },
  });
  return { svc, link, store, staticPeers, hubLinks, syncs, logChanged: () => logListener?.() };
}

describe('PhoneHubService (phone hub mode, ADR-052)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('saves a code, dials the hub, says hello and becomes a hub link', async () => {
    const t = setup();
    await t.svc.start();
    expect(t.staticPeers).toEqual([[]]);
    expect(t.link.dials).toEqual([]);

    expect(await t.svc.saveCode('nope', SELF)).toEqual({ ok: false, reason: 'INVALID_CODE' });
    expect(await t.svc.saveCode(`${SELF}@x:1`, SELF)).toEqual({ ok: false, reason: 'OWN_CODE' });
    expect(await t.svc.saveCode(`  ${CODE} `, SELF)).toEqual({ ok: true });
    expect(new TextDecoder().decode(t.store.data.get(HUB_BRIDGE_STORE_KEY))).toBe(CODE);
    expect(t.staticPeers.at(-1)).toEqual([
      { peerIdHex: HUB, host: 'hub.example.org', port: 50015 },
    ]);
    expect(t.link.dials).toEqual([HUB]);
    expect(t.svc.getState()).toMatchObject({ code: CODE, hubPeerIdHex: HUB, connected: false });

    // Redials every 5 s while the link is down.
    jest.advanceTimersByTime(5_000);
    expect(t.link.dials).toEqual([HUB, HUB]);

    // A LAN teammate and then the hub link come up: hello goes to the hub only.
    t.link.establish('lan1', LAN_MATE);
    t.link.establish('hub1', HUB);
    const hubSends = t.link.sent.filter((s) => s.channel === HUB_CHANNEL);
    expect(hubSends.map((s) => [s.linkId, [...s.body]])).toEqual([['hub1', [0, 1]]]);

    // The hub answers hello: it is now a hub link (native tunnels voice there), presence goes out
    // with the LAN teammate, and a catch-up sync starts.
    t.link.receive('hub1', [0, 1]);
    await flush();
    expect(t.hubLinks.at(-1)).toEqual(['hub1']);
    expect(t.syncs).toEqual(['hub1']);
    const presence = t.link.sent.filter((s) => s.linkId === 'hub1' && s.body[0] === 2);
    expect(presence.at(-1)?.body.length).toBe(2 + 32);
    expect(presence.at(-1)?.body[1]).toBe(1);
    expect(t.svc.getState().connected).toBe(true);

    // The hub reports a teammate online at its site.
    t.link.receive('hub1', [2, 1, ...Array(32).fill(0xfe)]);
    expect(t.svc.getState().remoteOnline).toEqual([FAR_MATE]);
    expect(bridgedMembers(t.svc.getState())).toEqual(
      new Map([
        [FAR_MATE, 'Online via bridge'],
        [HUB, 'Online · hub link'],
      ])
    );

    // Tunnelled UDP that reaches JS (native had not heard of the link yet) is ignored.
    t.link.receive('hub1', [1, 9, 9, 9]);

    // The log grows: a debounced sync on every link.
    t.syncs.length = 0;
    t.logChanged();
    t.logChanged();
    jest.advanceTimersByTime(300);
    expect(t.syncs.sort()).toEqual(['hub1', 'lan1']);

    // No redial while linked.
    const dials = t.link.dials.length;
    jest.advanceTimersByTime(10_000);
    expect(t.link.dials.length).toBe(dials);

    // Link drops: no longer a hub link; redial resumes.
    t.link.close('hub1');
    await flush();
    expect(t.hubLinks.at(-1)).toEqual([]);
    expect(t.svc.getState()).toMatchObject({ connected: false, remoteOnline: [] });
    expect(bridgedMembers(t.svc.getState()).size).toBe(0);
    jest.advanceTimersByTime(5_000);
    expect(t.link.dials.at(-1)).toBe(HUB);
    t.svc.stop();
  });

  it('loads the saved code at start and turning off stops dialling', async () => {
    const store = memStore();
    store.data.set(HUB_BRIDGE_STORE_KEY, new TextEncoder().encode(CODE));
    const t = setup(store);
    await t.svc.start();
    expect(t.staticPeers).toEqual([[{ peerIdHex: HUB, host: 'hub.example.org', port: 50015 }]]);
    expect(t.link.dials).toEqual([HUB]);
    expect(t.svc.getState().code).toBe(CODE);

    await t.svc.clearCode();
    expect(store.data.has(HUB_BRIDGE_STORE_KEY)).toBe(false);
    expect(t.staticPeers.at(-1)).toEqual([]);
    expect(t.svc.getState().code).toBeNull();
    jest.advanceTimersByTime(20_000);
    expect(t.link.dials).toEqual([HUB]);
    t.svc.stop();
  });

  it('ignores a corrupt saved code', async () => {
    const store = memStore();
    store.data.set(HUB_BRIDGE_STORE_KEY, Uint8Array.of(0xff, 0xfe));
    const t = setup(store);
    await t.svc.start();
    expect(t.svc.getState().code).toBeNull();
    expect(t.staticPeers).toEqual([[]]);
    t.svc.stop();
  });

  it('never says hello to a teammate that is not the configured hub', async () => {
    const t = setup();
    await t.svc.start();
    await t.svc.saveCode(CODE, SELF);
    t.link.establish('lan1', LAN_MATE);
    // A stray hello from a non-target is answered (it dialled us as a hub), but ordinary
    // teammates never get one unprompted.
    expect(t.link.sent.filter((s) => s.body[0] === 0)).toEqual([]);
    t.svc.stop();
  });
});
