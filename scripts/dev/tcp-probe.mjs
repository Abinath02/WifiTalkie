#!/usr/bin/env node
/**
 * PC TCP probe harness for Step 5c-2a single-phone verification.
 * Uses Node.js built-ins only (net). Not bundled into the mobile app.
 *
 * Scenarios:
 *   1. Frame header declaring length over the cap -> phone closes without buffering.
 *   2. RECORD frame (type=19) during HANDSHAKE -> phone closes immediately.
 *   3. 6 simultaneous idle connections -> max 4 handshakes accepted, >=2 rejected/closed immediately,
 *      and the 4 idle ones are closed by the phone's handshake deadline (~10s).
 *   4. Random garbage bytes -> phone closes immediately.
 *   5. 18 simultaneous connections -> link/handshake cap enforced cleanly.
 *
 * Usage:
 *   node scripts/dev/tcp-probe.mjs <phoneIp> <port> [all | 1 | 2 | 3 | 4 | 5]
 */

import { Buffer } from 'node:buffer';
import net from 'node:net';

function buildSessionHeader(type, version, bodyLen) {
  const buf = Buffer.alloc(6);
  buf.writeUInt8(type, 0);
  buf.writeUInt8(version, 1);
  buf.writeUInt32BE(bodyLen >>> 0, 2);
  return buf;
}

function connectAndWaitClose(ip, port, payload, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let connected = false;
    let settled = false;
    const sock = net.createConnection({ host: ip, port });

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ outcome, connected, elapsedMs: Date.now() - start });
    };

    const timer = setTimeout(() => finish('TIMEOUT_STILL_OPEN'), timeoutMs);

    sock.on('connect', () => {
      connected = true;
      if (payload && payload.length > 0) {
        sock.write(payload);
      }
    });
    sock.on('end', () => finish('CLOSED_BY_PEER'));
    sock.on('close', () => finish('CLOSED_BY_PEER'));
    sock.on('error', (err) => finish(`ERROR:${err.code || err.message}`));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runScenario1(ip, port) {
  // HS1 header claiming 1,000,000,000-byte body (way over cap)
  const giantHeader = buildSessionHeader(16, 1, 1_000_000_000);
  const res = await connectAndWaitClose(ip, port, giantHeader, 3000);
  const pass = res.connected && res.outcome === 'CLOSED_BY_PEER' && res.elapsedMs < 2000;
  console.log(`[S1 oversize-header] ${pass ? 'PASS' : 'FAIL'} ${JSON.stringify(res)}`);
  return pass;
}

async function runScenario2(ip, port) {
  // RECORD (type=19) header + 17-byte body during HANDSHAKE phase
  const recFrame = Buffer.concat([buildSessionHeader(19, 1, 17), Buffer.alloc(17, 0xaa)]);
  const res = await connectAndWaitClose(ip, port, recFrame, 3000);
  const pass = res.connected && res.outcome === 'CLOSED_BY_PEER' && res.elapsedMs < 2000;
  console.log(`[S2 record-in-handshake] ${pass ? 'PASS' : 'FAIL'} ${JSON.stringify(res)}`);
  return pass;
}

async function runScenario3(ip, port) {
  // 6 simultaneous idle connections: 4 admitted in HANDSHAKE (held ~10s until deadline), 2 closed fast (<2s)
  const promises = [];
  for (let i = 0; i < 6; i += 1) {
    promises.push(connectAndWaitClose(ip, port, null, 15_000));
  }
  const results = await Promise.all(promises);
  const fastClosed = results.filter(
    (r) => r.outcome !== 'TIMEOUT_STILL_OPEN' && r.elapsedMs < 3000
  );
  const deadlineClosed = results.filter(
    (r) => r.outcome === 'CLOSED_BY_PEER' && r.elapsedMs >= 8000 && r.elapsedMs <= 14_000
  );
  const stillOpen = results.filter((r) => r.outcome === 'TIMEOUT_STILL_OPEN');
  const pass = fastClosed.length >= 2 && deadlineClosed.length >= 3 && stillOpen.length === 0;
  console.log(
    `[S3 6-idle-hs-cap+deadline] ${pass ? 'PASS' : 'FAIL'} fastClosed=${fastClosed.length} deadlineClosed=${deadlineClosed.length} stillOpen=${stillOpen.length} times=${results.map((r) => r.elapsedMs).join(',')}`
  );
  return pass;
}

async function runScenario4(ip, port) {
  // Random garbage bytes (bad version/type)
  const garbage = Buffer.from([0xff, 0x99, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
  const res = await connectAndWaitClose(ip, port, garbage, 3000);
  const pass = res.connected && res.outcome === 'CLOSED_BY_PEER' && res.elapsedMs < 2000;
  console.log(`[S4 random-garbage] ${pass ? 'PASS' : 'FAIL'} ${JSON.stringify(res)}`);
  return pass;
}

async function runScenario5(ip, port) {
  // 18 simultaneous connections -> at most 4 held open, >= 14 rejected/closed immediately, then clean up
  const sockets = [];
  const start = Date.now();
  const closedFast = [];
  const stillAliveAt1500 = [];

  for (let i = 0; i < 18; i += 1) {
    const s = net.createConnection({ host: ip, port });
    let closed = false;
    const markClosed = () => {
      if (!closed) {
        closed = true;
        closedFast.push(Date.now() - start);
      }
    };
    s.on('end', markClosed);
    s.on('close', markClosed);
    s.on('error', markClosed);
    sockets.push({ s, isClosed: () => closed });
  }

  await sleep(1500);
  for (const item of sockets) {
    if (!item.isClosed()) {
      stillAliveAt1500.push(item);
    }
    item.s.destroy();
  }
  await sleep(300);

  const pass = stillAliveAt1500.length <= 4 && closedFast.length >= 14;
  console.log(
    `[S5 18-conn-cap] ${pass ? 'PASS' : 'FAIL'} heldOpenAt1.5s=${stillAliveAt1500.length} closedFast=${closedFast.length}`
  );
  return pass;
}

async function main() {
  const [ip, portStr, mode = 'all'] = process.argv.slice(2);
  if (!ip || !portStr) {
    console.error(
      'Usage: node scripts/dev/tcp-probe.mjs <phoneIp> <port> [all | 1 | 2 | 3 | 4 | 5]'
    );
    process.exit(1);
  }
  const port = Number(portStr);
  const selected = mode === 'all' ? ['1', '2', '4', '5', '3'] : [mode];

  let allPassed = true;
  for (const id of selected) {
    let ok = false;
    if (id === '1') ok = await runScenario1(ip, port);
    else if (id === '2') ok = await runScenario2(ip, port);
    else if (id === '3') ok = await runScenario3(ip, port);
    else if (id === '4') ok = await runScenario4(ip, port);
    else if (id === '5') ok = await runScenario5(ip, port);
    else throw new Error(`Unknown scenario: ${id}`);
    allPassed = allPassed && ok;
    await sleep(300);
  }

  console.log(`TCP probe overall: ${allPassed ? 'PASS' : 'FAIL'}`);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('tcp-probe failed:', err.message);
  process.exit(1);
});
