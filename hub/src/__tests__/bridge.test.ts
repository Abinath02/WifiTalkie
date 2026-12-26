/**
 * Internet bridge (ADR-050), end to end in one process. Two "sites", each its own fake mDNS bus:
 * site 1 has hub A (reachable) and member X; site 2 has hub B (dials A with a bridge code) and
 * member Y. X and Y are hubs with the bridge switched off, standing in for phones. X and Y never
 * see each other; chat, floor and voice must cross A <-> B.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemberRole } from '../../../src/core/identity';
import { setLogLevel } from '../../../src/core/logger';
import { Hub } from '../hubApp';
import { formatBridgeCode, parseBridgeCode, type BridgeTarget } from '../net/bridge';
import type { VoiceFrame } from '../net/voiceEngine';
import { FakeMdnsBus } from '../testing/fakeMdnsBus';

function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  what = 'condition',
  ms = 15_000
): Promise<T> {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      const v = await fn();
      if (v) return resolve(v as T);
      if (Date.now() - t0 > ms) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 25);
    };
    void tick();
  });
}

describe('bridge codes', () => {
  const id = 'ab'.repeat(32);
  it('round-trips host names, IPv4 and IPv6', () => {
    expect(parseBridgeCode(formatBridgeCode(id, 'hub.example.net', 50015))).toEqual({
      peerIdHex: id,
      host: 'hub.example.net',
      port: 50015,
    });
    expect(parseBridgeCode(` ${id.toUpperCase()}@100.64.1.2:7 `)).toEqual({
      peerIdHex: id,
      host: '100.64.1.2',
      port: 7,
    });
    expect(parseBridgeCode(formatBridgeCode(id, 'fd7a:115c::1', 50015))?.host).toBe('fd7a:115c::1');
  });

  it('rejects malformed codes', () => {
    for (const bad of [
      '',
      'hub:1',
      `${id.slice(2)}@h:1`,
      `${id}@h`,
      `${id}@h:0`,
      `${id}@h:70000`,
      `${id}@a b:1`,
    ]) {
      expect(parseBridgeCode(bad)).toBeNull();
    }
  });
});

describe('hub bridge', () => {
  const dirs: string[] = [];
  const hubs: Hub[] = [];
  beforeAll(() => setLogLevel('error'));
  afterAll(async () => {
    for (const h of hubs) await h.stop();
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // Windows may hold the SQLite file a moment longer.
      }
    }
    setLogLevel('debug');
  });

  function makeHub(
    bus: FakeMdnsBus,
    suffix: string,
    opts: { bridges?: BridgeTarget[]; bridgeEnabled?: boolean } = {}
  ): Hub {
    const dir = mkdtempSync(join(tmpdir(), 'wtbridge-'));
    dirs.push(dir);
    const hub = new Hub({
      dataDir: dir,
      interfaceIp: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      instanceSuffix: suffix,
      log: () => undefined,
      mdnsTransport: bus.transport('127.0.0.1'),
      ...opts,
    });
    hubs.push(hub);
    return hub;
  }

  async function joinTeam(admin: Hub, hub: Hub, invite: string, name: string): Promise<void> {
    expect((await hub.previewInvite(invite)).ok).toBe(true);
    const req = await hub.confirmAndRequest(name);
    if (!req.ok) throw new Error(req.error);
    const welcome = await admin.identity.issueWelcome(req.requestText, MemberRole.MEMBER);
    if (!welcome.ok) throw new Error(welcome.error.code);
    expect(await hub.acceptWelcome(welcome.value.welcomeText)).toEqual({ ok: true });
  }

  it('carries chat, presence, floor and voice between two sites', async () => {
    const site1 = new FakeMdnsBus();
    const site2 = new FakeMdnsBus();
    const a = makeHub(site1, 'a00001');
    const x = makeHub(site1, 'a00002', { bridgeEnabled: false });
    const team = await a.identity.createTeam('Two Sites', 'HubA');
    if (!team.ok) throw new Error(team.error.code);
    await a.chat.markIdentityBornWithDb();
    await joinTeam(a, x, team.value.inviteText, 'Xavier');
    await a.start();
    await x.start();

    const aPeer = a.link.getPublicState().localPeerIdHex!;
    const code = formatBridgeCode(aPeer, '127.0.0.1', a.engine.tcpPort);
    const b = makeHub(site2, 'b00001', { bridges: [parseBridgeCode(code)!] });
    const y = makeHub(site2, 'b00002', { bridgeEnabled: false });
    await joinTeam(a, b, team.value.inviteText, 'HubB');
    await joinTeam(a, y, team.value.inviteText, 'Yara');
    await b.start();
    await y.start();

    // A: X + B. B: A + Y. X and Y are on different buses and never link.
    await waitFor(
      () =>
        a.link.getEstablishedLinks().length === 2 &&
        b.link.getEstablishedLinks().length === 2 &&
        a.bridge.status().some((s) => s.connected) &&
        b.bridge.status().every((s) => s.connected),
      'links'
    );
    expect(x.link.getEstablishedLinks()).toHaveLength(1);
    expect(y.link.getEstablishedLinks()).toHaveLength(1);
    expect(b.bridge.status()).toEqual([
      expect.objectContaining({ peerIdHex: aPeer, dialled: true, connected: true }),
    ]);

    // Chat written at one site reaches the other through both hubs (resync on log growth), both
    // ways, with the author's name: the sync carries X's member cert to site 2.
    expect(await x.sendText(1, 'hello from site 1')).toEqual({ ok: true });
    await waitFor(
      async () =>
        (await y.timeline(1))?.some((m) => m.text === 'hello from site 1' && m.author === 'Xavier'),
      'chat at site 2'
    );
    expect(await y.sendText(1, 'site 2 here')).toEqual({ ok: true });
    await waitFor(
      async () => (await x.timeline(1))?.some((m) => m.text === 'site 2 here'),
      'chat at site 1'
    );

    // A photo crosses too: each hub keeps it and hands it on (ADR-069).
    const photo = randomBytes(100_000);
    const meta = { roomId: 1, kind: 'photo', name: 'p.jpg', width: 4, height: 3, caption: '' };
    const header = Buffer.from(JSON.stringify(meta)).toString('base64url');
    expect(await x.sendFile(header, photo)).toEqual({ ok: true });
    const seen = await waitFor(
      async () => (await y.timeline(1))?.find((m) => m.file?.action === 'open'),
      'photo at site 2',
      25_000
    );
    expect(y.files.readAll(seen.file?.hash ?? '')?.equals(photo)).toBe(true);

    // Presence: A's console shows Yara (site 2) as online via the bridge.
    const st = await waitFor(async () => {
      const s = await a.consoleState();
      return s.members.find((m) => m.name === 'Yara')?.presence === 'online' ? s : null;
    }, 'presence');
    expect(st.members.find((m) => m.name === 'Yara')?.statusText).toBe('Online via bridge');
    expect(st.bridges).toEqual([
      { name: 'HubB', dialled: false, connected: true, remoteOnline: 1 },
    ]);

    // Floor + voice: X talks on its LAN; Y (other site) sees X holding the channel and hears it.
    const heard: VoiceFrame[] = [];
    y.engine.floor.onVoice((f) => heard.push(f));
    x.engine.floor.pttDown(1);
    const xShort = x.link.getPublicState().localPeerIdHex!.slice(0, 16);
    await waitFor(
      () => y.engine.floor.list().find((t) => t.holderShortIdHex === xShort),
      'X floor at Y'
    );
    for (let i = 0; i < 5; i += 1) {
      expect(x.engine.floor.sendVoiceFrame(1, Uint8Array.of(0xf8, i))).toBe(true);
    }
    await waitFor(() => heard.length === 5, 'voice at Y');
    expect(heard.map((f) => f.opus[1])).toEqual([0, 1, 2, 3, 4]);
    x.engine.floor.pttUp(1);
    await waitFor(() => y.engine.floor.list().length === 0, 'stop at Y');

    // And back: Y talks, X hears. Duplicate packets are never relayed twice.
    const heardX: VoiceFrame[] = [];
    x.engine.floor.onVoice((f) => heardX.push(f));
    const yBefore = y.engine.floor.stats();
    const bOutBefore = b.bridge.status()[0].udpOut;
    y.engine.floor.pttDown(1);
    await waitFor(() => x.engine.floor.list().length === 1, 'Y floor at X');
    y.engine.floor.sendVoiceFrame(1, Uint8Array.of(0xf8, 9));
    await waitFor(() => heardX.length === 1, 'voice at X');
    y.engine.floor.pttUp(1);
    await waitFor(() => x.engine.floor.list().length === 0, 'stop at X');
    const bStat = b.bridge.status()[0];
    const yAfter = y.engine.floor.stats();
    const ySealed = yAfter.txFloor - yBefore.txFloor + (yAfter.txVoice - yBefore.txVoice);
    // Out from B: each packet Y sealed (START, voice, STOP, plus any heartbeat if the hold ran
    // long on a busy machine) exactly once, not the 3 repeats of each floor packet.
    expect(ySealed).toBeGreaterThanOrEqual(3);
    expect(bStat.udpOut - bOutBefore).toBe(ySealed);
    expect(bStat.syncs).toBeGreaterThan(0);
    expect(bStat.udpIn).toBeGreaterThanOrEqual(7); // X's START, 5 voice, STOP
  }, 60_000);
});
