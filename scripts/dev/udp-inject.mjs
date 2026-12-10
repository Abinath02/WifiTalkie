#!/usr/bin/env node
/**
 * PC UDP vector injector for Step 5c-2a single-phone verification.
 * Uses Node.js built-ins only (dgram, fs, path, url). Not bundled into the mobile app.
 *
 * Examples:
 *   node scripts/dev/udp-inject.mjs --print-key random:0
 *   node scripts/dev/udp-inject.mjs --print-key crypto
 *   node scripts/dev/udp-inject.mjs 172.20.10.5 50005 suite
 *   node scripts/dev/udp-inject.mjs 172.20.10.5 50005 random:0-19 --replay --tamper --unknown-room --wrong-epoch
 */

import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function loadJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

function hexToBuf(hex) {
  return Buffer.from(hex, 'hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function selectVectors(selector, envelopeRandom, cryptoVec) {
  if (selector === 'crypto') {
    const pa = cryptoVec.packetAead;
    return [
      {
        label: 'crypto.voice',
        roomId: pa.roomId,
        keyEpoch: pa.keyEpoch,
        roomKeyHex: pa.roomKeyHex,
        wireHex: pa.voice.wireHex,
      },
      {
        label: 'crypto.floor',
        roomId: pa.roomId,
        keyEpoch: pa.keyEpoch,
        roomKeyHex: pa.roomKeyHex,
        wireHex: pa.floor.wireHex,
      },
    ];
  }

  if (selector === 'suite') {
    return envelopeRandom.sealed.slice(0, 20).map((v) => ({
      label: `random:${v.id}`,
      roomId: v.roomId,
      keyEpoch: v.keyEpoch,
      roomKeyHex: v.roomKeyHex,
      wireHex: v.wireHex,
    }));
  }

  const rangeMatch = /^random:(\d+)-(\d+)$/.exec(selector);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    return envelopeRandom.sealed.slice(start, end + 1).map((v) => ({
      label: `random:${v.id}`,
      roomId: v.roomId,
      keyEpoch: v.keyEpoch,
      roomKeyHex: v.roomKeyHex,
      wireHex: v.wireHex,
    }));
  }

  const singleMatch = /^random:(\d+)$/.exec(selector);
  if (singleMatch) {
    const idx = Number(singleMatch[1]);
    const v = envelopeRandom.sealed[idx];
    if (!v) {
      throw new Error(`No vector at random:${idx}`);
    }
    return [
      {
        label: `random:${v.id}`,
        roomId: v.roomId,
        keyEpoch: v.keyEpoch,
        roomKeyHex: v.roomKeyHex,
        wireHex: v.wireHex,
      },
    ];
  }

  throw new Error(`Unknown selector "${selector}". Use suite, crypto, random:<i|start-end>.`);
}

function sendUdp(socket, ip, port, buf) {
  return new Promise((resolve, reject) => {
    socket.send(buf, port, ip, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const envelopeRandom = loadJson('spec/vectors/envelope_random.json');
  const cryptoVec = loadJson('spec/vectors/crypto.json');

  if (args[0] === '--print-key') {
    const selector = args[1] ?? 'random:0';
    const items = selectVectors(selector, envelopeRandom, cryptoVec);
    for (const item of items) {
      console.log(`${item.label} -> ${item.roomId}:${item.keyEpoch}:${item.roomKeyHex}`);
    }
    return;
  }

  if (args.length < 2) {
    console.error(
      'Usage:\n' +
        '  node scripts/dev/udp-inject.mjs --print-key [crypto | random:<idx>]\n' +
        '  node scripts/dev/udp-inject.mjs <phoneIp> <port> [suite | crypto | random:<start>-<end>] [--replay] [--tamper] [--unknown-room] [--wrong-epoch]'
    );
    process.exit(1);
  }

  const phoneIp = args[0];
  const port = Number(args[1]);
  const selector = args[2] && !args[2].startsWith('--') ? args[2] : 'suite';
  const flags = new Set(args.slice(2).filter((a) => a.startsWith('--')));
  const isSuite = selector === 'suite';

  const vectors = selectVectors(selector, envelopeRandom, cryptoVec);
  const sock = dgram.createSocket('udp4');

  let sentValid = 0;
  let sentReplay = 0;
  let sentTamper = 0;
  let sentUnknownRoom = 0;
  let sentWrongEpoch = 0;

  try {
    for (const v of vectors) {
      await sendUdp(sock, phoneIp, port, hexToBuf(v.wireHex));
      sentValid += 1;
      await sleep(20);
    }

    if (isSuite || flags.has('--replay')) {
      // Replay vector 0 exact bytes -> REPLAY_DUPLICATE
      await sendUdp(sock, phoneIp, port, hexToBuf(vectors[0].wireHex));
      sentReplay += 1;
      await sleep(20);
    }

    if (isSuite || flags.has('--tamper')) {
      // Flip 1 bit in the trailing GCM tag of vector 0 -> AUTH_FAILED
      const tampered = hexToBuf(vectors[0].wireHex);
      tampered[tampered.length - 1] ^= 0x01;
      await sendUdp(sock, phoneIp, port, tampered);
      sentTamper += 1;
      await sleep(20);
    }

    if (isSuite || flags.has('--unknown-room')) {
      // Send a sealed packet from an unloaded roomId (index 250 in envelope_random.json) -> UNKNOWN_KEY
      const unknownVec = envelopeRandom.sealed[250];
      await sendUdp(sock, phoneIp, port, hexToBuf(unknownVec.wireHex));
      sentUnknownRoom += 1;
      await sleep(20);
    }

    if (isSuite || flags.has('--wrong-epoch')) {
      // Flip keyEpoch (byte offset 16 in common header) of vector 0 -> UNKNOWN_KEY
      const wrongEpoch = hexToBuf(vectors[0].wireHex);
      wrongEpoch[16] = (wrongEpoch[16] + 1) & 0xff;
      await sendUdp(sock, phoneIp, port, wrongEpoch);
      sentWrongEpoch += 1;
      await sleep(20);
    }

    console.log(
      `UDP inject complete -> ${phoneIp}:${port} (selector=${selector}): ` +
        `valid=${sentValid} replay=${sentReplay} tamper=${sentTamper} unknownRoom=${sentUnknownRoom} wrongEpoch=${sentWrongEpoch}`
    );
  } finally {
    sock.close();
  }
}

main().catch((err) => {
  console.error('udp-inject failed:', err.message);
  process.exit(1);
});
