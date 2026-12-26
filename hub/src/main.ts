/**
 * WifiTalkie hub (roadmap step 16, ADR-048): a laptop / Raspberry Pi team member with a web console.
 *
 *   npm run hub -- [--ip 192.168.1.20] [--web 7300] [--tcp 50015] [--udp 50005] [--data DIR] [--verbose]
 *                  [--bridge <peerId>@host:port ...] [--public-host NAME]
 *                  [--keep-files 7|30|90|0]
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import qrcode from 'qrcode-generator';

import { setLogLevel } from '../../src/core/logger';
import { KEEP_DAYS_CHOICES } from '../../src/services/storage';

import { isDnsName, isIpv4, loadOrMakeCert } from './http/selfCert';
import { ConsoleServer } from './http/server';
import { VoiceSocket } from './http/voiceSocket';
import { Hub } from './hubApp';
import { formatBridgeCode, parseBridgeCode, type BridgeTarget } from './net/bridge';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function pickInterfaceIp(): string | null {
  const candidates: { name: string; ip: string }[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        candidates.push({ name, ip: a.address });
      }
    }
  }
  const wifi = candidates.find((c) => /wi-?fi|wlan|wireless/i.test(c.name));
  return (wifi ?? candidates[0])?.ip ?? null;
}

function terminalQr(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  const lines: string[] = [];
  for (let r = -2; r < n + 2; r += 2) {
    let line = '  ';
    for (let c = -2; c < n + 2; c += 1) {
      const top = dark(r, c);
      const bottom = dark(r + 1, c);
      line += top && bottom ? ' ' : top ? '▄' : bottom ? '▀' : '█';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * The mDNS instance name stays the same across restarts, so phones replace the old record
 * instead of briefly seeing two hubs. Random, not derived from the peerId (nothing to leak).
 */
function stableInstanceSuffix(dataDir: string): string {
  const file = join(dataDir, 'instance.txt');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{6}$/.test(saved)) return saved;
  } catch {
    // first run
  }
  const suffix = randomBytes(3).toString('hex');
  writeFileSync(file, suffix);
  return suffix;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ip: { type: 'string' },
      web: { type: 'string', default: '7300' },
      tcp: { type: 'string', default: '50015' },
      udp: { type: 'string', default: '50005' },
      data: { type: 'string' },
      verbose: { type: 'boolean', default: false },
      bridge: { type: 'string', multiple: true },
      'public-host': { type: 'string' },
      'keep-files': { type: 'string' },
    },
  });
  setLogLevel(values.verbose ? 'debug' : 'warn');
  const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

  const ip = values.ip ?? pickInterfaceIp();
  if (!ip) {
    console.error('No LAN IPv4 address found. Connect to the team Wi-Fi or pass --ip.');
    process.exit(1);
  }
  const base = process.env.LOCALAPPDATA ?? homedir();
  const dataDir = resolve(
    values.data ?? join(base, process.env.LOCALAPPDATA ? 'WifiTalkieHub' : '.wifitalkie-hub')
  );
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const publicHost = values['public-host']?.trim().toLowerCase();
  if (publicHost !== undefined && !isIpv4(publicHost) && !isDnsName(publicHost)) {
    console.error(
      `--public-host must be an IPv4 address or a DNS name (e.g. hub.example.org): ${publicHost}`
    );
    process.exit(1);
  }

  const keepFiles = values['keep-files'];
  const keepDays = KEEP_DAYS_CHOICES.find((d) => String(d) === keepFiles);
  if (keepFiles !== undefined && keepDays === undefined) {
    console.error('--keep-files must be 7, 30 or 90 (days), or 0 to keep files always');
    process.exit(1);
  }

  const bridges: BridgeTarget[] = [];
  for (const code of values.bridge ?? []) {
    const t = parseBridgeCode(code);
    if (!t) {
      console.error(`Not a bridge code: ${code}  (expected <peerId>@host:port from the other hub)`);
      process.exit(1);
    }
    bridges.push(t);
  }

  const hub = new Hub({
    dataDir,
    interfaceIp: ip,
    tcpPort: Number(values.tcp),
    udpPort: Number(values.udp),
    instanceSuffix: stableInstanceSuffix(dataDir),
    log,
    bridges,
    keepDays,
  });
  await hub.start();

  const voice = new VoiceSocket({
    engine: hub.engine.floor,
    nameOf: (id) => hub.nameOfShortId(id),
  });
  const server = new ConsoleServer({
    hub,
    webDir: join(here, '..', 'web'),
    vendor: { 'vendor/qrcode.js': join(repoRoot, 'node_modules', 'qrcode-generator', 'qrcode.js') },
    voice,
    // Reachable from the internet: a longer PIN on top of the login lock (ADR-051).
    pinDigits: publicHost ? 8 : 6,
    log,
  });
  const webPort = await server.listen(Number(values.web));
  // Voice needs a secure page (microphone, WebCodecs): HTTPS on the next port for LAN browsers.
  const tls = loadOrMakeCert(dataDir, ip, publicHost ? [publicHost] : []);
  const httpsPort = await server.listen(webPort + 1, '0.0.0.0', tls);
  const url = `http://${ip}:${webPort}/`;
  const secureUrl = `https://${ip}:${httpsPort}/`;

  console.log('');
  console.log(
    `  WifiTalkie hub on ${ip}  (team link tcp ${hub.engine.tcpPort}, floor udp ${hub.engine.udpPort})`
  );
  console.log(`  Data folder: ${dataDir}`);
  console.log('');
  console.log(
    `  Web console:  ${secureUrl}   (voice works here and on http://localhost:${webPort}/)`
  );
  console.log(`                ${url}   (no voice from other devices)`);
  if (publicHost) {
    console.log(
      `  From outside: https://${publicHost}:${httpsPort}/   (forward tcp ${httpsPort} only, not ${webPort})`
    );
  }
  console.log(`  Console PIN:  ${server.pin}`);
  console.log(`  Certificate:  ${tls.fingerprint}`);
  const selfPeer = hub.link.getPublicState().localPeerIdHex;
  if (selfPeer) {
    const host = publicHost ?? ip;
    console.log(`  Bridge code:  ${formatBridgeCode(selfPeer, host, hub.engine.tcpPort)}`);
    if (!publicHost) {
      console.log(
        `                (for another site: put this hub's internet address or VPN name in place of ${ip},`
      );
      console.log(
        `                 forward tcp ${hub.engine.tcpPort} to it, and start the other hub with --bridge CODE)`
      );
    }
  }
  for (const b of bridges) console.log(`  Bridging to:  ${b.host}:${b.port}`);
  console.log('');
  console.log(terminalQr(secureUrl));
  console.log('');
  console.log("  Scan with a phone on the same Wi-Fi. The browser warns about the hub's own");
  console.log('  certificate once: continue, then enter the PIN. Ctrl+C stops the hub.');
  console.log('');

  const shutdown = () => {
    log('hub: stopping');
    server.close();
    void hub.stop().finally(() => setTimeout(() => process.exit(0), 300));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`hub failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
