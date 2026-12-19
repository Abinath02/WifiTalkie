import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Hub } from '../hubApp';
import {
  ADDRESS_MAX_FAILS,
  ADDRESS_WINDOW_MS,
  GLOBAL_FIRST_LOCK_MS,
  GLOBAL_MAX_LOCK_MS,
  GLOBAL_STEP,
  isLocalAddress,
  isLoopback,
  LoginGuard,
} from '../http/loginGuard';
import { isDnsName, loadOrMakeCert, makeSelfSignedCert } from '../http/selfCert';
import { ConsoleServer, makePin } from '../http/server';

describe('LoginGuard', () => {
  let now = 1_000_000;
  const clock = () => now;

  it('blocks one address after 5 wrong PINs for the rest of the minute', () => {
    const g = new LoginGuard(clock);
    for (let i = 0; i < ADDRESS_MAX_FAILS; i += 1) {
      expect(g.check('203.0.113.5').ok).toBe(true);
      g.fail('203.0.113.5');
      now += 1000;
    }
    const v = g.check('203.0.113.5');
    expect(v).toEqual({ ok: false, scope: 'address', retryAfterMs: ADDRESS_WINDOW_MS - 5000 });
    expect(g.check('203.0.113.6').ok).toBe(true); // other addresses unaffected
    now += ADDRESS_WINDOW_MS;
    expect(g.check('203.0.113.5').ok).toBe(true);
  });

  it('locks the whole hub every 10 wrong PINs, doubling to 1 h, but never the laptop', () => {
    const g = new LoginGuard(clock);
    const locks: number[] = [];
    let addr = 0;
    for (let i = 1; i <= GLOBAL_STEP * 8; i += 1) {
      // A new address each time, so only the hub-wide lock can stop it.
      const r = g.fail(`198.51.100.${addr++ % 250}`);
      if (r.lockedForMs) {
        locks.push(r.lockedForMs);
        expect(g.check('192.0.2.1')).toEqual({
          ok: false,
          scope: 'hub',
          retryAfterMs: r.lockedForMs,
        });
        expect(g.check('127.0.0.1').ok).toBe(true);
        expect(g.check('::1').ok).toBe(true);
        now += r.lockedForMs;
        expect(g.check('192.0.2.1').ok).toBe(true);
      }
      now += ADDRESS_WINDOW_MS; // keep per-address limits out of the way
    }
    expect(locks).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((m) => m * 60_000));
    expect(locks[0]).toBe(GLOBAL_FIRST_LOCK_MS);
    expect(Math.max(...locks)).toBe(GLOBAL_MAX_LOCK_MS);
  });

  it('does not count the laptop toward the hub-wide lock', () => {
    const g = new LoginGuard(clock);
    for (let i = 0; i < GLOBAL_STEP * 2; i += 1) {
      expect(g.fail('127.0.0.1').lockedForMs).toBeNull();
      now += ADDRESS_WINDOW_MS;
    }
    expect(g.check('192.0.2.1').ok).toBe(true);
  });

  it('keeps the address table bounded', () => {
    const g = new LoginGuard(clock);
    for (let i = 0; i < 20_000; i += 1) {
      g.fail(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
      if (i % 997 === 0) now += ADDRESS_WINDOW_MS;
    }
    const size = (g as unknown as { perAddress: Map<string, number[]> }).perAddress.size;
    expect(size).toBeLessThanOrEqual(4096);
  });
});

describe('address helpers', () => {
  it.each([
    ['127.0.0.1', true, true],
    ['::1', true, true],
    ['::ffff:127.0.0.1', true, true],
    ['10.1.2.3', false, true],
    ['172.16.0.1', false, true],
    ['172.31.255.1', false, true],
    ['172.32.0.1', false, false],
    ['192.168.1.20', false, true],
    ['::ffff:192.168.1.20', false, true],
    ['100.101.102.103', false, true],
    ['100.128.0.1', false, false],
    ['169.254.3.4', false, true],
    ['fd7a:115c:a1e0::1', false, true],
    ['fe80::1', false, true],
    ['8.8.8.8', false, false],
    ['2001:db8::1', false, false],
    [undefined, false, false],
  ])('%s loopback=%s local=%s', (addr, loop, local) => {
    expect(isLoopback(addr)).toBe(loop);
    expect(isLocalAddress(addr)).toBe(local);
  });

  it('accepts DNS names, not IPs or junk', () => {
    expect(isDnsName('hub.example.org')).toBe(true);
    expect(isDnsName('laptop.tail1234.ts.net')).toBe(true);
    expect(isDnsName('my-hub')).toBe(true);
    expect(isDnsName('1.2.3.4')).toBe(false);
    expect(isDnsName('*.example.org')).toBe(false);
    expect(isDnsName('-bad.example')).toBe(false);
    expect(isDnsName('a b')).toBe(false);
    expect(isDnsName('')).toBe(false);
  });

  it('makes PINs of the asked length', () => {
    expect(makePin()).toMatch(/^\d{6}$/);
    expect(makePin(8)).toMatch(/^\d{8}$/);
  });
});

describe('certificate names', () => {
  it('carries the public host as a DNS or IP name', () => {
    const c = new X509Certificate(
      makeSelfSignedCert(['192.168.1.20', 'Hub.Example.org', '203.0.113.7']).certPem
    );
    expect(c.checkHost('hub.example.org')).toBe('hub.example.org');
    expect(c.checkHost('localhost')).toBe('localhost');
    expect(c.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(c.checkIP('203.0.113.7')).toBe('203.0.113.7');
    expect(c.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(c.checkHost('other.example.org')).toBeUndefined();
  });

  it('remakes the saved certificate when the public host is added, keeps it otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-cert-'));
    try {
      const a = loadOrMakeCert(dir, '192.168.1.20');
      expect(loadOrMakeCert(dir, '192.168.1.20').fingerprint).toBe(a.fingerprint);
      const b = loadOrMakeCert(dir, '192.168.1.20', ['hub.example.org']);
      expect(b.fingerprint).not.toBe(a.fingerprint);
      const saved = new X509Certificate(readFileSync(join(dir, 'tls-cert.pem'), 'utf8'));
      expect(saved.checkHost('hub.example.org')).toBe('hub.example.org');
      expect(loadOrMakeCert(dir, '192.168.1.20', ['hub.example.org']).fingerprint).toBe(
        b.fingerprint
      );
      // Dropping --public-host keeps the cert (it still covers the IP).
      expect(loadOrMakeCert(dir, '192.168.1.20').fingerprint).toBe(b.fingerprint);
      // Apple's browsers refuse more than 825 days; one saved by an older hub is replaced.
      const days = (c: X509Certificate) =>
        (Date.parse(c.validTo) - Date.parse(c.validFrom)) / 86_400_000;
      expect(days(saved)).toBeLessThanOrEqual(825);
      const old = makeSelfSignedCert(['192.168.1.20'], new Date(), 825);
      expect(days(new X509Certificate(old.certPem))).toBe(826);
      writeFileSync(join(dir, 'tls-key.pem'), old.keyPem);
      writeFileSync(join(dir, 'tls-cert.pem'), old.certPem);
      expect(loadOrMakeCert(dir, '192.168.1.20').fingerprint).not.toBe(old.fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('console login', () => {
  interface Reply {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }

  const cert = makeSelfSignedCert([]);
  let now = 5_000_000;
  let server: ConsoleServer;
  let httpPort: number;
  let httpsPort: number;
  const logs: string[] = [];

  beforeEach(async () => {
    logs.length = 0;
    const hub = { subscribe: () => () => undefined } as unknown as Hub;
    server = new ConsoleServer(
      { hub, webDir: tmpdir(), vendor: {}, pin: '24681357', log: (m) => logs.push(m) },
      new LoginGuard(() => now)
    );
    httpPort = await server.listen(0, '127.0.0.1');
    httpsPort = await server.listen(0, '127.0.0.1', cert);
  });

  afterEach(() => server.close());

  function login(pin: string, secure = false): Promise<Reply> {
    const body = JSON.stringify({ pin });
    const opts = {
      host: '127.0.0.1',
      port: secure ? httpsPort : httpPort,
      path: '/api/login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      // Trust only the hub's own certificate: also checks that it names 127.0.0.1.
      ca: cert.certPem,
      agent: false as const,
    };
    return new Promise((resolve, reject) => {
      const req = (secure ? httpsRequest : httpRequest)(opts, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
        );
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('takes an 8-digit PIN, rejects prefixes, and limits wrong tries per address', async () => {
    expect((await login('246813')).status).toBe(401); // a 6-digit prefix is not enough
    for (let i = 1; i < ADDRESS_MAX_FAILS; i += 1)
      expect((await login('00000000')).status).toBe(401);
    const blocked = await login('24681357');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBe(60);
    expect(String(blocked.body.error)).toMatch(/Try again in 60 seconds/);
    expect(logs.filter((l) => l.startsWith('console: wrong PIN from 127.0.0.1'))).toHaveLength(
      ADDRESS_MAX_FAILS
    );
    expect(logs.join('\n')).not.toContain('24681357'); // the PIN is never logged
    now += ADDRESS_WINDOW_MS;
    const ok = await login('24681357');
    expect(ok.status).toBe(200);
    expect(String(ok.headers['set-cookie'])).not.toContain('Secure');
    expect(logs).toContain('console: logged in from 127.0.0.1');
  });

  it('marks the session cookie Secure when logging in over HTTPS', async () => {
    const r = await login('24681357', true);
    expect(r.status).toBe(200);
    expect(String(r.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict; Secure$/);
  });
});
