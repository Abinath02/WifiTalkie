#!/usr/bin/env node
/**
 * Logcat secret-hygiene scanner (Step 5c-2c).
 * Reads `adb -s <serial> logcat -d` output from stdin, reports total bytes scanned
 * and every distinct 64-hex-character string with its occurrence count.
 *
 * Uses Node.js built-ins only. Never bundled into the mobile app.
 *
 * Usage:
 *   adb -s <serial> logcat -d | node scripts/dev/scan-logcat.mjs [--public <hex1,hex2,...>]
 */

import { Buffer } from 'node:buffer';

const HEX64_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;

function parsePublicSet(argv) {
  const pub = new Set();
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--public' && i + 1 < argv.length) {
      for (const item of argv[i + 1].split(',')) {
        const clean = item.trim().toLowerCase();
        if (clean.length === 64) {
          pub.add(clean);
        }
      }
      i += 1;
    }
  }
  return pub;
}

const publicAllowlist = parsePublicSet(process.argv);

/** @type {Buffer[]} */
const chunks = [];
let totalBytes = 0;

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  totalBytes += buf.length;
  chunks.push(buf);
});

process.stdin.on('end', () => {
  const text = Buffer.concat(chunks).toString('utf8');
  /** @type {Map<string, { count: number; sampleLine: string }>} */
  const matches = new Map();
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    let m;
    HEX64_RE.lastIndex = 0;
    while ((m = HEX64_RE.exec(line)) !== null) {
      const hex = m[0].toLowerCase();
      const existing = matches.get(hex);
      if (existing) {
        existing.count += 1;
      } else {
        matches.set(hex, {
          count: 1,
          sampleLine: line.length > 160 ? `${line.slice(0, 160)}...` : line,
        });
      }
    }
  }

  console.log(`Scanned ${totalBytes} bytes (${lines.length} lines)`);
  console.log(`Distinct 64-hex matches: ${matches.size}`);

  const sorted = Array.from(matches.entries()).sort((a, b) => b[1].count - a[1].count);
  for (const [hex, info] of sorted) {
    const cls = publicAllowlist.has(hex) ? 'PUBLIC(allowlisted)' : 'UNCLASSIFIED';
    console.log(`  [${cls}] count=${info.count} hex=${hex} | sample: ${info.sampleLine}`);
  }
});
