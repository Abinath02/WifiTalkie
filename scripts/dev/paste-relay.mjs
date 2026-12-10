#!/usr/bin/env node
/**
 * Localhost DEV paste relay for moving onboarding payloads (invite / request / welcome)
 * between two Android test devices over `adb -s <serial> reverse tcp:8099 tcp:8099`.
 *
 * Uses Node.js built-ins only. Never bundled into the mobile app.
 *
 * Endpoints (127.0.0.1:8099):
 *   PUT /slot/<name>  -> store UTF-8 plain text (max 64 KiB)
 *   GET /slot/<name>  -> return stored UTF-8 plain text (404 if absent)
 *   DELETE /slot/<name> -> remove stored slot
 *
 * Usage:
 *   node scripts/dev/paste-relay.mjs [port]
 */

import { Buffer } from 'node:buffer';
import http from 'node:http';

const HOST = '127.0.0.1';
const PORT = Number(process.argv[2] ?? 8099);
const MAX_BODY_BYTES = 64 * 1024;
const SLOT_NAME_RE = /^\/slot\/([a-zA-Z0-9_-]{1,32})$/;

/** @type {Map<string, string>} */
const slots = new Map();

function sendText(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? '').split('?')[0];
  const match = SLOT_NAME_RE.exec(urlPath);
  if (!match) {
    sendText(res, 404, 'Not found. Use /slot/<name> (alphanumeric, -, _, 1..32 chars).\n');
    return;
  }
  const slotName = match[1];

  if (req.method === 'GET') {
    const value = slots.get(slotName);
    if (value === undefined) {
      sendText(res, 404, `Slot "${slotName}" is empty.\n`);
      return;
    }
    sendText(res, 200, value);
    return;
  }

  if (req.method === 'DELETE') {
    slots.delete(slotName);
    sendText(res, 200, 'OK\n');
    return;
  }

  if (req.method === 'PUT') {
    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        sendText(res, 413, `Payload exceeds ${MAX_BODY_BYTES} bytes.\n`);
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8');
      slots.set(slotName, text);
      sendText(res, 200, `Stored ${totalBytes} bytes in slot "${slotName}".\n`);
    });

    req.on('error', () => {
      if (!aborted) {
        aborted = true;
        sendText(res, 400, 'Read error.\n');
      }
    });
    return;
  }

  sendText(res, 405, 'Method not allowed. Use GET, PUT, or DELETE.\n');
});

server.listen(PORT, HOST, () => {
  console.log(`paste-relay listening on http://${HOST}:${PORT} (max ${MAX_BODY_BYTES} bytes/slot)`);
});
