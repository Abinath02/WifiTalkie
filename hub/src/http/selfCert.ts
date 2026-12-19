/**
 * Self-signed TLS certificate for the console's HTTPS port. Browsers only allow the microphone
 * and WebCodecs on a secure origin, and a phone opening http://<laptop-ip> is not one, so the
 * hub also serves HTTPS with this certificate (the browser warns once; the terminal prints the
 * certificate's SHA-256 fingerprint to compare).
 *
 * Node can sign but not build X.509, so the DER is put together here: v3, ECDSA P-256 /
 * SHA-256, subjectAltName = the hub IP + localhost (+ the `--public-host` name, ADR-051). Kept in
 * the data folder and remade when a name is missing or it is within 30 days of expiry.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VALID_DAYS = 820;
/** Apple's browsers refuse certificates valid for longer, so older ones are made again. */
const MAX_VALID_MS = 825 * 24 * 3600 * 1000;
const RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
}

const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const oid = (bytes: number[]) => tlv(0x06, Buffer.from(bytes));
const OID_ECDSA_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_CN = [0x55, 0x04, 0x03];
const OID_SAN = [0x55, 0x1d, 0x11];
const OID_BASIC_CONSTRAINTS = [0x55, 0x1d, 0x13];
const OID_EXT_KEY_USAGE = [0x55, 0x1d, 0x25];
const OID_SERVER_AUTH = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];

function time(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const body = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050
    ? tlv(0x17, Buffer.from(`${p(y % 100)}${body}`, 'ascii')) // UTCTime
    : tlv(0x18, Buffer.from(`${y}${body}`, 'ascii')); // GeneralizedTime
}

function ipBytes(ip: string): Buffer | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return null;
  return Buffer.from(parts);
}

export interface SelfCert {
  keyPem: string;
  certPem: string;
  /** SHA-256 of the DER certificate, as AA:BB:... */
  fingerprint: string;
}

export function isIpv4(host: string): boolean {
  return ipBytes(host) !== null;
}

/** A DNS name the certificate can carry (letters, digits, hyphens, dots; no wildcards). */
export function isDnsName(name: string): boolean {
  return (
    name.length <= 253 &&
    /^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      name
    )
  );
}

/**
 * `hosts` are the names the browser may use: IPv4 addresses go in as IP entries, DNS names
 * (a public name or a VPN name such as a Tailscale MagicDNS host) as DNS entries.
 */
export function makeSelfSignedCert(
  hosts: string[],
  now = new Date(),
  validDays = VALID_DAYS
): SelfCert {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01; // positive, no leading zero
  const alg = seq(oid(OID_ECDSA_SHA256));
  const name = seq(tlv(0x31, seq(oid(OID_CN), tlv(0x0c, Buffer.from('WifiTalkie Hub', 'utf8')))));
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + validDays * 24 * 3600 * 1000);
  const altNames: Buffer[] = [tlv(0x82, Buffer.from('localhost', 'ascii'))];
  const seen = new Set<string>(['localhost']);
  for (const host of ['127.0.0.1', ...hosts]) {
    const key = host.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const b = ipBytes(host);
    if (b) altNames.push(tlv(0x87, b));
    else if (isDnsName(host)) altNames.push(tlv(0x82, Buffer.from(key, 'ascii')));
  }
  const extensions = tlv(
    0xa3,
    seq(
      seq(oid(OID_BASIC_CONSTRAINTS), tlv(0x04, seq())),
      seq(oid(OID_EXT_KEY_USAGE), tlv(0x04, seq(oid(OID_SERVER_AUTH)))),
      seq(oid(OID_SAN), tlv(0x04, seq(...altNames)))
    )
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version v3
    tlv(0x02, serial),
    alg,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    extensions
  );
  const signature = sign('sha256', tbs, privateKey); // DER ECDSA-Sig-Value
  const der = seq(tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der
    .toString('base64')
    .replace(/.{64}/g, '$&\n')
    .trim()}\n-----END CERTIFICATE-----\n`;
  return {
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certPem,
    fingerprint: fingerprintOf(der),
  };
}

function fingerprintOf(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g)?.join(':') ?? '';
}

function covers(x: X509Certificate, host: string): boolean {
  return ipBytes(host) ? x.checkIP(host) !== undefined : x.checkHost(host) !== undefined;
}

/**
 * Loads the saved certificate, or makes (and saves) a new one when missing, stale, or not
 * covering the hub IP and every extra host (e.g. the `--public-host` name).
 */
export function loadOrMakeCert(dataDir: string, ip: string, extraHosts: string[] = []): SelfCert {
  const hosts = [ip, ...extraHosts];
  const keyFile = join(dataDir, 'tls-key.pem');
  const certFile = join(dataDir, 'tls-cert.pem');
  if (existsSync(keyFile) && existsSync(certFile)) {
    try {
      const certPem = readFileSync(certFile, 'utf8');
      const x = new X509Certificate(certPem);
      const until = new Date(x.validTo).getTime();
      const fresh =
        until - Date.now() > RENEW_BEFORE_MS &&
        until - new Date(x.validFrom).getTime() <= MAX_VALID_MS;
      if (fresh && hosts.every((h) => covers(x, h))) {
        return {
          keyPem: readFileSync(keyFile, 'utf8'),
          certPem,
          fingerprint: fingerprintOf(x.raw),
        };
      }
    } catch {
      // unreadable: make a new one
    }
  }
  const cert = makeSelfSignedCert(hosts);
  writeFileSync(keyFile, cert.keyPem, { mode: 0o600 });
  writeFileSync(certFile, cert.certPem);
  return cert;
}
