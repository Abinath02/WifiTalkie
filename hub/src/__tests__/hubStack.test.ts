/**
 * End to end in one process: an "admin" hub creates a team, a second hub joins with the same
 * invite -> join request -> welcome steps a phone uses, both find each other over a fake mDNS
 * bus, link over real TCP on 127.0.0.1 (real handshake + SecureChannel), and chat syncs.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemberRole } from '../../../src/core/identity';
import { setLogLevel } from '../../../src/core/logger';
import { ConsoleServer } from '../http/server';
import { Hub } from '../hubApp';
import { FakeMdnsBus } from '../testing/fakeMdnsBus';

/** Small HTTP client (the jest-expo preset replaces global fetch with a mock). */
function http(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}
): Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  bytes: Buffer;
  json: () => unknown;
}> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: init.method ?? 'GET', headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bytes,
          json: () => JSON.parse(bytes.toString('utf8')),
        });
      });
    });
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 10_000
): Promise<T> {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      const v = await fn();
      if (v) return resolve(v as T);
      if (Date.now() - t0 > ms) return reject(new Error('timed out'));
      setTimeout(tick, 25);
    };
    void tick();
  });
}

describe('hub stack', () => {
  const dirs: string[] = [];
  const hubs: Hub[] = [];
  beforeAll(() => setLogLevel('error'));
  afterAll(async () => {
    for (const h of hubs) await h.stop();
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // Windows may hold the SQLite file a moment longer; the OS temp cleaner gets it.
      }
    }
    setLogLevel('debug');
  });

  function makeHub(bus: FakeMdnsBus, suffix: string): Hub {
    const dir = mkdtempSync(join(tmpdir(), 'wthub-'));
    dirs.push(dir);
    const hub = new Hub({
      dataDir: dir,
      interfaceIp: '127.0.0.1',
      tcpPort: 0,
      udpPort: 0,
      instanceSuffix: suffix,
      log: () => undefined,
      mdnsTransport: bus.transport('127.0.0.1'),
    });
    hubs.push(hub);
    return hub;
  }

  it('joins a team, links, and syncs chat both ways; the console API needs the PIN', async () => {
    const bus = new FakeMdnsBus();
    const admin = makeHub(bus, 'aaaaaa');
    const member = makeHub(bus, 'bbbbbb');

    const team = await admin.identity.createTeam('Test Team', 'Cmdr');
    if (!team.ok) throw new Error(team.error.code);
    await admin.chat.markIdentityBornWithDb();
    const preview = await member.previewInvite(team.value.inviteText);
    expect(preview).toEqual({
      ok: true,
      teamName: 'Test Team',
      fingerprint: team.value.invite.fingerprint,
    });
    const req = await member.confirmAndRequest('Hub');
    if (!req.ok) throw new Error(req.error);
    const welcome = await admin.identity.issueWelcome(req.requestText, MemberRole.MEMBER);
    if (!welcome.ok) throw new Error(welcome.error.code);
    expect(await member.acceptWelcome(welcome.value.welcomeText)).toEqual({ ok: true });

    await admin.start();
    await member.start();
    await waitFor(
      () =>
        admin.link.getEstablishedLinks().length === 1 &&
        member.link.getEstablishedLinks().length === 1
    );

    expect(await admin.sendText(1, 'hello hub')).toEqual({ ok: true });
    const got = await waitFor(async () =>
      (await member.timeline(1))?.find((m) => m.text === 'hello hub')
    );
    expect(got.author).toBe('Cmdr');
    expect(await member.sendText(1, 'hub here')).toEqual({ ok: true });
    await waitFor(async () => (await admin.timeline(1))?.some((m) => m.text === 'hub here'));

    // Site board (ADR-066): a member hub warns the team; only the leader closes the leader's own.
    const danger = { do: 'danger', what: 'Gas', place: 'Shaft 2', level: 'stop' };
    expect(await member.fieldAction(danger)).toEqual({ ok: true });
    await waitFor(() => admin.fieldState().dangers.rows.length === 1);
    expect(admin.fieldState().dangers.rows[0]).toMatchObject({ what: 'Gas', canClose: true });
    expect(await admin.fieldAction({ ...danger, what: 'Loose rock' })).toEqual({ ok: true });
    const both = await waitFor(() => {
      const rows = member.fieldState().dangers.rows;
      return rows.length === 2 && rows;
    });
    const rock = both.find((d) => d.what === 'Loose rock');
    expect(rock?.canClose).toBe(false);
    expect(await member.fieldAction({ do: 'safe', id: rock?.id })).toMatchObject({ denied: true });
    expect(await admin.fieldAction({ do: 'safe', id: rock?.id })).toEqual({ ok: true });
    await waitFor(() => member.fieldState().dangers.rows.length === 1);
    expect(await member.fieldAction({ do: 'roll' })).toMatchObject({ denied: true });
    expect(await admin.fieldAction({ do: 'roll' })).toEqual({ ok: true });
    await waitFor(() => member.fieldState().roll !== null);
    expect(member.fieldState().headcount.title).toBe('1 of 2 answered');
    expect(await admin.fieldAction({ do: 'report', hours: 8, note: 'Pump off' })).toMatchObject({
      report: expect.stringMatching(/KEEP OUT: Gas · Shaft 2[^]*Pump off/),
    });

    // Job board (ADR-067): the leader chooses the hub, the hub's own request is closed by the leader.
    const pick = admin.fieldState().jobs.people[0];
    expect(pick.name).toBe('Hub');
    const job = { do: 'job', what: 'Fix pump', place: 'Shaft 2', urgent: true, for: pick.id };
    expect(await admin.fieldAction(job)).toEqual({ ok: true });
    const fix = await waitFor(() => member.fieldState().jobs.rows[0]);
    expect(fix).toMatchObject({ state: 'For Hub, no answer yet', canClose: false });
    expect(fix.dangers).toEqual(['Gas · Shaft 2']);
    expect(await member.fieldAction(job)).toMatchObject({ denied: true });
    expect(await member.fieldAction({ ...job, what: 'Bring water', for: '' })).toEqual({
      ok: true,
    });
    const water = await waitFor(() =>
      admin.fieldState().jobs.rows.find((j) => j.what === 'Bring water')
    );
    expect(await admin.fieldAction({ do: 'jobDone', id: water.id })).toEqual({ ok: true });
    await waitFor(() => member.fieldState().jobs.rows.length === 1);

    // Supplies (ADR-074): written by one side, changed by the other.
    const fuel = { do: 'supply', id: '', what: 'Fuel', place: 'Gate', amount: '20 l', level: 'ok' };
    expect(await member.fieldAction(fuel)).toEqual({ ok: true });
    const seen = await waitFor(() => admin.fieldState().supplies.rows[0]);
    expect(await admin.fieldAction({ ...fuel, id: seen.id, level: 'out' })).toEqual({ ok: true });
    const empty = await waitFor(() =>
      member.fieldState().supplies.rows.find((s) => s.level === 'out')
    );
    expect(empty).toMatchObject({ id: seen.id, what: 'Fuel', amount: '' });

    const st = await member.consoleState();
    expect(st.hub.status).toBe('member');
    expect(st.hub.teamName).toBe('Test Team');
    expect(st.rooms.map((r) => r.roomId)).toEqual([1]);
    const names = st.members.map((m) => `${m.name}:${m.presence}`).sort();
    expect(names).toEqual(['Cmdr:online', 'Hub:online']);
    // Only public fields: no key material, seeds or certificates in what the console sees.
    expect(JSON.stringify(st)).not.toMatch(/seed|secret|private|roomKey|sendKey|recvKey|cert/i);

    const server = new ConsoleServer({
      hub: member,
      webDir: __dirname,
      vendor: {},
      pin: '123456',
      log: () => undefined,
    });
    const port = await server.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    try {
      expect((await http(`${base}/api/state`)).status).toBe(401);
      const bad = await http(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '000000' }),
      });
      expect(bad.status).toBe(401);
      const cross = await http(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
        body: JSON.stringify({ pin: '123456' }),
      });
      expect(cross.status).toBe(403);
      const ok = await http(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '123456' }),
      });
      expect(ok.status).toBe(200);
      const cookie = (ok.headers['set-cookie']?.[0] ?? '').split(';')[0];
      const state = await http(`${base}/api/state`, { headers: { cookie } });
      expect(state.status).toBe(200);
      const chat = await http(`${base}/api/chat?room=1`, { headers: { cookie } });
      const body = chat.json() as { messages: { text: string }[] };
      expect(body.messages.map((m) => m.text)).toEqual(
        expect.arrayContaining(['hello hub', 'hub here'])
      );
      expect((await http(`${base}/api/field`)).status).toBe(401);
      const board = await http(`${base}/api/field`, { headers: { cookie } });
      expect(board.json()).toMatchObject({
        canLead: false,
        dangers: { title: '1 open · 1 keep out' },
      });
      const post = (body: object, headers: Record<string, string>) =>
        http(`${base}/api/field`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
      expect((await post({ do: 'rollEnd' }, {})).status).toBe(401);
      expect((await post({ do: 'rollEnd' }, { cookie })).status).toBe(403);
      expect((await post(danger, { cookie, Origin: 'http://evil.example' })).status).toBe(403);
      expect((await http(`${base}/%2e%2e/package.json`)).status).toBe(404);

      // Photos and files (ADR-069): from the browser to the hub, over the link, and shown again.
      const upload = (bytes: Buffer, headers: Record<string, string>, over: object = {}) =>
        http(`${base}/api/file`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-File-Meta': Buffer.from(
              JSON.stringify({
                roomId: 1,
                kind: 'photo',
                name: 'rock.jpg',
                mime: 'image/jpeg',
                width: 40,
                height: 30,
                caption: 'Loose rock',
                ...over,
              })
            ).toString('base64url'),
            ...headers,
          },
          body: bytes,
        });
      const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(120_000)]);
      expect((await upload(photo, {})).status).toBe(401);
      expect((await upload(photo, { cookie, Origin: 'http://evil.example' })).status).toBe(403);
      expect((await upload(photo, { cookie, 'X-File-Meta': 'x' })).status).toBe(400);
      expect((await upload(Buffer.alloc(0), { cookie })).status).toBe(400);
      expect((await upload(photo, { cookie })).status).toBe(200);
      const shown = await waitFor(async () =>
        (await admin.timeline(1))?.find((m) => m.file?.action === 'open')
      );
      expect(shown.file).toMatchObject({ kind: 'photo', name: 'rock.jpg', caption: 'Loose rock' });
      const hash = shown.file?.hash ?? '';
      expect(admin.files.readAll(hash)?.equals(photo)).toBe(true);
      const file = (h: string, headers: Record<string, string> = { cookie }) =>
        http(`${base}/api/file?hash=${h}`, { headers });
      const got = await file(hash);
      expect(got.bytes.equals(photo)).toBe(true);
      expect(got.headers).toMatchObject({
        'content-type': 'image/jpeg',
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      expect((await file(hash, {})).status).toBe(401);
      for (const bad of ['', '..%2f..%2fsecrets.json', '0'.repeat(64)])
        expect((await file(bad)).status).toBe(404);

      // A page is saved, never opened, whatever its sender calls it.
      const page = Buffer.from('<script>alert(1)</script>');
      const asFile = { kind: 'file', name: 'a.html', mime: 'text/html', caption: '' };
      expect((await upload(page, { cookie }, asFile)).status).toBe(200);
      const rows = (await member.timeline(1)) ?? [];
      const mine = rows.find((m) => m.file?.name === 'a.html');
      expect((await file(mine?.file?.hash ?? '')).headers).toMatchObject({
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment',
      });

      // Deleted here, the leader still has it.
      expect(await member.files.remove(hash)).toBe(true);
      expect((await file(hash)).status).toBe(404);
    } finally {
      server.close();
    }
  }, 30_000);
});
