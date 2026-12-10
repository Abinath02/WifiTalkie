import { SHA256_SIZE } from '../crypto';
import { CERT_MAX_NAME_BYTES, CERT_MIN_STRUCTURAL_SIZE, REVOCATION_SIZE } from '../identity';
import { ENTRY_MAX_SIZE, ENTRY_MIN_SIZE, type LogEntry, type StreamHead } from '../log';
import type { DirectorySummary } from '../directory';
import {
  FRAME_HEADER_SIZE,
  FRAME_VERSION,
  FrameType,
  MAX_DIR_WANTS,
  MAX_ENTRIES_PER_FRAME,
  MAX_FRAME_BODY,
  MAX_FRAME_SIZE,
  MAX_REV_WANTS,
  MAX_STREAM_WANTS,
  MAX_SUMMARY_STREAMS,
  MAX_WANT_COUNT,
  type DecodeBodyResult,
  type DecodeFrameResult,
  type DirBody,
  type EntriesBody,
  type FrameTypeValue,
  type RevWantItem,
  type StreamWantItem,
  type SummaryBody,
  type WantBody,
} from './types';

const SUMMARY_FIXED_OVERHEAD = 32 + 2 + 2 + 2 + 1; // 39
const SUMMARY_DIR_ITEM_SIZE = 64; // 32 peerId + 32 certHash
const SUMMARY_REV_ITEM_SIZE = 36; // 32 revokedPeerId + 4 revSeq
const SUMMARY_STREAM_ITEM_SIZE = 76; // 4 roomId + 32 author + 4 head + 32 headHash + 4 maxSeq

const WANT_FIXED_OVERHEAD = 2 + 2 + 2; // 6
const WANT_DIR_ITEM_SIZE = 32;
const WANT_REV_ITEM_SIZE = 36;
const WANT_STREAM_ITEM_SIZE = 42; // 4 roomId + 32 author + 4 fromSeq + 2 maxCount

const CERT_MIN_WIRE_SIZE = CERT_MIN_STRUCTURAL_SIZE + 1; // 172 (nameLen >= 1)
const CERT_MAX_WIRE_SIZE = CERT_MIN_STRUCTURAL_SIZE + CERT_MAX_NAME_BYTES; // 203

/** Smallest page body a transport may request: must still fit one max-size entry. */
export const MIN_PAGE_BODY = 3 + 2 + ENTRY_MAX_SIZE;

function clampMaxBody(maxBody: number): number {
  if (!Number.isInteger(maxBody) || maxBody < MIN_PAGE_BODY) {
    throw new RangeError(`maxBody must be an integer >= ${MIN_PAGE_BODY}`);
  }
  return maxBody > MAX_FRAME_BODY ? MAX_FRAME_BODY : maxBody;
}

function wrapFrame(type: FrameTypeValue, body: Uint8Array): Uint8Array {
  if (body.byteLength > MAX_FRAME_BODY) {
    throw new RangeError(`Frame body ${body.byteLength} exceeds max ${MAX_FRAME_BODY}`);
  }
  const out = new Uint8Array(FRAME_HEADER_SIZE + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, type);
  view.setUint8(1, FRAME_VERSION);
  view.setUint32(2, body.byteLength, false);
  out.set(body, FRAME_HEADER_SIZE);
  return out;
}

export function encodeSummaryBody(body: SummaryBody): Uint8Array {
  if (body.teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  if (body.streamItems.length > MAX_SUMMARY_STREAMS) {
    throw new RangeError(
      `SUMMARY streamCount ${body.streamItems.length} exceeds max ${MAX_SUMMARY_STREAMS}`
    );
  }
  const totalLen =
    SUMMARY_FIXED_OVERHEAD +
    body.dirItems.length * SUMMARY_DIR_ITEM_SIZE +
    body.revItems.length * SUMMARY_REV_ITEM_SIZE +
    body.streamItems.length * SUMMARY_STREAM_ITEM_SIZE;
  if (totalLen > MAX_FRAME_BODY) {
    throw new RangeError(`SUMMARY body ${totalLen} exceeds max ${MAX_FRAME_BODY}`);
  }

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  out.set(body.teamId, off);
  off += SHA256_SIZE;

  view.setUint16(off, body.dirItems.length, false);
  off += 2;
  for (let i = 0; i < body.dirItems.length; i += 1) {
    const item = body.dirItems[i];
    if (item.peerId.byteLength !== SHA256_SIZE || item.certHash.byteLength !== SHA256_SIZE) {
      throw new RangeError('SUMMARY dir item must have 32-byte peerId and certHash');
    }
    out.set(item.peerId, off);
    off += SHA256_SIZE;
    out.set(item.certHash, off);
    off += SHA256_SIZE;
  }

  view.setUint16(off, body.revItems.length, false);
  off += 2;
  for (let i = 0; i < body.revItems.length; i += 1) {
    const item = body.revItems[i];
    if (item.revokedPeerId.byteLength !== SHA256_SIZE) {
      throw new RangeError('SUMMARY rev item must have 32-byte revokedPeerId');
    }
    out.set(item.revokedPeerId, off);
    off += SHA256_SIZE;
    view.setUint32(off, item.revSeq >>> 0, false);
    off += 4;
  }

  view.setUint16(off, body.streamItems.length, false);
  off += 2;
  for (let i = 0; i < body.streamItems.length; i += 1) {
    const item = body.streamItems[i];
    if (item.author.byteLength !== SHA256_SIZE || item.headHash.byteLength !== SHA256_SIZE) {
      throw new RangeError('SUMMARY stream item must have 32-byte author and headHash');
    }
    view.setUint32(off, item.roomId >>> 0, false);
    off += 4;
    out.set(item.author, off);
    off += SHA256_SIZE;
    view.setUint32(off, item.head >>> 0, false);
    off += 4;
    out.set(item.headHash, off);
    off += SHA256_SIZE;
    view.setUint32(off, item.maxSeq >>> 0, false);
    off += 4;
  }

  view.setUint8(off, body.more ? 1 : 0);
  return out;
}

export function encodeSummaryFrame(body: SummaryBody): Uint8Array {
  return wrapFrame(FrameType.SUMMARY, encodeSummaryBody(body));
}

export function decodeSummaryBody(body: Uint8Array): DecodeBodyResult<SummaryBody> {
  if (body.byteLength < SUMMARY_FIXED_OVERHEAD || body.byteLength > MAX_FRAME_BODY) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;

  const teamId = body.slice(off, off + SHA256_SIZE);
  off += SHA256_SIZE;

  const dirCount = view.getUint16(off, false);
  off += 2;
  // Validate remaining bytes BEFORE allocating array (guards against hostile counts).
  if (off + dirCount * SUMMARY_DIR_ITEM_SIZE + 5 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const dirItems = new Array<{ peerId: Uint8Array; certHash: Uint8Array }>(dirCount);
  for (let i = 0; i < dirCount; i += 1) {
    const peerId = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const certHash = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    dirItems[i] = { peerId, certHash };
  }

  const revCount = view.getUint16(off, false);
  off += 2;
  if (off + revCount * SUMMARY_REV_ITEM_SIZE + 3 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const revItems = new Array<{ revokedPeerId: Uint8Array; revSeq: number }>(revCount);
  for (let i = 0; i < revCount; i += 1) {
    const revokedPeerId = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const revSeq = view.getUint32(off, false);
    off += 4;
    revItems[i] = { revokedPeerId, revSeq };
  }

  const streamCount = view.getUint16(off, false);
  off += 2;
  if (streamCount > MAX_SUMMARY_STREAMS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  const expectedEnd = off + streamCount * SUMMARY_STREAM_ITEM_SIZE + 1;
  if (expectedEnd > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (expectedEnd < body.byteLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const streamItems = new Array<StreamHead>(streamCount);
  for (let i = 0; i < streamCount; i += 1) {
    const roomId = view.getUint32(off, false);
    off += 4;
    const author = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const head = view.getUint32(off, false);
    off += 4;
    const headHash = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const maxSeq = view.getUint32(off, false);
    off += 4;
    streamItems[i] = { roomId, author, head, headHash, maxSeq };
  }

  const moreByte = view.getUint8(off);
  if (moreByte !== 0 && moreByte !== 1) {
    return { ok: false, reason: 'BAD_FLAG' };
  }

  return {
    ok: true,
    body: {
      teamId,
      dirItems,
      revItems,
      streamItems,
      more: moreByte === 1,
    },
  };
}

/**
 * Paginates a full directory summary + stream head list into 1 or more SUMMARY frames,
 * respecting the 64 KiB frame limit and max 256 stream items per frame.
 *
 * `maxBody` lets a transport with a smaller message budget (e.g. the TCP link, which spends 2 B
 * on tags) ask for smaller pages. It can only shrink pages; decoders still accept MAX_FRAME_BODY.
 */
export function encodeSummaryPages(
  teamId: Uint8Array,
  dirSummary: DirectorySummary,
  streams: readonly StreamHead[],
  maxBody: number = MAX_FRAME_BODY
): Uint8Array[] {
  const limit = clampMaxBody(maxBody);
  const frames: Uint8Array[] = [];
  let dirIdx = 0;
  let revIdx = 0;
  let streamIdx = 0;

  while (true) {
    let used = SUMMARY_FIXED_OVERHEAD;
    const pageDir = [];
    const pageRev = [];
    const pageStreams = [];

    while (dirIdx < dirSummary.certs.length && used + SUMMARY_DIR_ITEM_SIZE <= limit) {
      pageDir.push(dirSummary.certs[dirIdx]);
      dirIdx += 1;
      used += SUMMARY_DIR_ITEM_SIZE;
    }

    while (
      dirIdx === dirSummary.certs.length &&
      revIdx < dirSummary.revocations.length &&
      used + SUMMARY_REV_ITEM_SIZE <= limit
    ) {
      pageRev.push(dirSummary.revocations[revIdx]);
      revIdx += 1;
      used += SUMMARY_REV_ITEM_SIZE;
    }

    while (
      dirIdx === dirSummary.certs.length &&
      revIdx === dirSummary.revocations.length &&
      streamIdx < streams.length &&
      pageStreams.length < MAX_SUMMARY_STREAMS &&
      used + SUMMARY_STREAM_ITEM_SIZE <= limit
    ) {
      pageStreams.push(streams[streamIdx]);
      streamIdx += 1;
      used += SUMMARY_STREAM_ITEM_SIZE;
    }

    const hasMore =
      dirIdx < dirSummary.certs.length ||
      revIdx < dirSummary.revocations.length ||
      streamIdx < streams.length;

    frames.push(
      encodeSummaryFrame({
        teamId,
        dirItems: pageDir,
        revItems: pageRev,
        streamItems: pageStreams,
        more: hasMore,
      })
    );

    if (!hasMore) {
      break;
    }
  }

  return frames;
}

export function encodeWantBody(body: WantBody): Uint8Array {
  if (body.dirWants.length > MAX_DIR_WANTS) {
    throw new RangeError(`WANT dirWantCount ${body.dirWants.length} exceeds max ${MAX_DIR_WANTS}`);
  }
  if (body.revWants.length > MAX_REV_WANTS) {
    throw new RangeError(`WANT revWantCount ${body.revWants.length} exceeds max ${MAX_REV_WANTS}`);
  }
  if (body.streamWants.length > MAX_STREAM_WANTS) {
    throw new RangeError(
      `WANT streamWantCount ${body.streamWants.length} exceeds max ${MAX_STREAM_WANTS}`
    );
  }

  const totalLen =
    WANT_FIXED_OVERHEAD +
    body.dirWants.length * WANT_DIR_ITEM_SIZE +
    body.revWants.length * WANT_REV_ITEM_SIZE +
    body.streamWants.length * WANT_STREAM_ITEM_SIZE;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  view.setUint16(off, body.dirWants.length, false);
  off += 2;
  for (let i = 0; i < body.dirWants.length; i += 1) {
    const peerId = body.dirWants[i];
    if (peerId.byteLength !== SHA256_SIZE) {
      throw new RangeError('WANT dirWant must be 32-byte peerId');
    }
    out.set(peerId, off);
    off += SHA256_SIZE;
  }

  view.setUint16(off, body.revWants.length, false);
  off += 2;
  for (let i = 0; i < body.revWants.length; i += 1) {
    const item = body.revWants[i];
    if (item.revokedPeerId.byteLength !== SHA256_SIZE) {
      throw new RangeError('WANT revWant must have 32-byte revokedPeerId');
    }
    out.set(item.revokedPeerId, off);
    off += SHA256_SIZE;
    view.setUint32(off, item.revSeq >>> 0, false);
    off += 4;
  }

  view.setUint16(off, body.streamWants.length, false);
  off += 2;
  for (let i = 0; i < body.streamWants.length; i += 1) {
    const item = body.streamWants[i];
    if (item.author.byteLength !== SHA256_SIZE) {
      throw new RangeError('WANT streamWant must have 32-byte author');
    }
    if (!Number.isInteger(item.fromSeq) || item.fromSeq < 1 || item.fromSeq > 0xffffffff) {
      throw new RangeError(`WANT fromSeq must be u32 >= 1, got ${item.fromSeq}`);
    }
    if (!Number.isInteger(item.maxCount) || item.maxCount < 1 || item.maxCount > MAX_WANT_COUNT) {
      throw new RangeError(`WANT maxCount must be 1..${MAX_WANT_COUNT}, got ${item.maxCount}`);
    }
    view.setUint32(off, item.roomId >>> 0, false);
    off += 4;
    out.set(item.author, off);
    off += SHA256_SIZE;
    view.setUint32(off, item.fromSeq >>> 0, false);
    off += 4;
    view.setUint16(off, item.maxCount, false);
    off += 2;
  }

  return out;
}

export function encodeWantFrame(body: WantBody): Uint8Array {
  return wrapFrame(FrameType.WANT, encodeWantBody(body));
}

export function decodeWantBody(body: Uint8Array): DecodeBodyResult<WantBody> {
  if (body.byteLength < WANT_FIXED_OVERHEAD || body.byteLength > MAX_FRAME_BODY) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;

  const dirWantCount = view.getUint16(off, false);
  off += 2;
  if (dirWantCount > MAX_DIR_WANTS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  if (off + dirWantCount * WANT_DIR_ITEM_SIZE + 4 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const dirWants = new Array<Uint8Array>(dirWantCount);
  for (let i = 0; i < dirWantCount; i += 1) {
    dirWants[i] = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
  }

  const revWantCount = view.getUint16(off, false);
  off += 2;
  if (revWantCount > MAX_REV_WANTS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  if (off + revWantCount * WANT_REV_ITEM_SIZE + 2 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const revWants = new Array<RevWantItem>(revWantCount);
  for (let i = 0; i < revWantCount; i += 1) {
    const revokedPeerId = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const revSeq = view.getUint32(off, false);
    off += 4;
    revWants[i] = { revokedPeerId, revSeq };
  }

  const streamWantCount = view.getUint16(off, false);
  off += 2;
  if (streamWantCount > MAX_STREAM_WANTS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  const expectedEnd = off + streamWantCount * WANT_STREAM_ITEM_SIZE;
  if (expectedEnd > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (expectedEnd < body.byteLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const streamWants = new Array<StreamWantItem>(streamWantCount);
  for (let i = 0; i < streamWantCount; i += 1) {
    const roomId = view.getUint32(off, false);
    off += 4;
    const author = body.slice(off, off + SHA256_SIZE);
    off += SHA256_SIZE;
    const fromSeq = view.getUint32(off, false);
    off += 4;
    const maxCount = view.getUint16(off, false);
    off += 2;
    if (fromSeq === 0) {
      return { ok: false, reason: 'BAD_SEQ' };
    }
    if (maxCount < 1 || maxCount > MAX_WANT_COUNT) {
      return { ok: false, reason: 'BAD_COUNT' };
    }
    streamWants[i] = { roomId, author, fromSeq, maxCount };
  }

  return { ok: true, body: { dirWants, revWants, streamWants } };
}

export function encodeDirBody(body: DirBody): Uint8Array {
  if (body.certs.length > MAX_DIR_WANTS) {
    throw new RangeError(`DIR certCount ${body.certs.length} exceeds max ${MAX_DIR_WANTS}`);
  }
  if (body.revocations.length > MAX_REV_WANTS) {
    throw new RangeError(`DIR revCount ${body.revocations.length} exceeds max ${MAX_REV_WANTS}`);
  }

  let totalLen = 4; // certCount u16 + revCount u16
  for (let i = 0; i < body.certs.length; i += 1) {
    const len = body.certs[i].byteLength;
    if (len < CERT_MIN_WIRE_SIZE || len > CERT_MAX_WIRE_SIZE) {
      throw new RangeError(`DIR cert length ${len} out of range`);
    }
    totalLen += 2 + len;
  }
  for (let i = 0; i < body.revocations.length; i += 1) {
    const len = body.revocations[i].byteLength;
    if (len !== REVOCATION_SIZE) {
      throw new RangeError(`DIR revocation length ${len} must be ${REVOCATION_SIZE}`);
    }
    totalLen += 2 + len;
  }
  if (totalLen > MAX_FRAME_BODY) {
    throw new RangeError(`DIR body ${totalLen} exceeds max ${MAX_FRAME_BODY}`);
  }

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  view.setUint16(off, body.certs.length, false);
  off += 2;
  for (let i = 0; i < body.certs.length; i += 1) {
    const cert = body.certs[i];
    view.setUint16(off, cert.byteLength, false);
    off += 2;
    out.set(cert, off);
    off += cert.byteLength;
  }

  view.setUint16(off, body.revocations.length, false);
  off += 2;
  for (let i = 0; i < body.revocations.length; i += 1) {
    const rev = body.revocations[i];
    view.setUint16(off, rev.byteLength, false);
    off += 2;
    out.set(rev, off);
    off += rev.byteLength;
  }

  return out;
}

export function encodeDirFrame(body: DirBody): Uint8Array {
  return wrapFrame(FrameType.DIR, encodeDirBody(body));
}

export function decodeDirBody(body: Uint8Array): DecodeBodyResult<DirBody> {
  if (body.byteLength < 4 || body.byteLength > MAX_FRAME_BODY) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;

  const certCount = view.getUint16(off, false);
  off += 2;
  if (certCount > MAX_DIR_WANTS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  if (off + certCount * (2 + CERT_MIN_WIRE_SIZE) + 2 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const certs = new Array<Uint8Array>(certCount);
  for (let i = 0; i < certCount; i += 1) {
    if (off + 2 > body.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    const len = view.getUint16(off, false);
    off += 2;
    if (len < CERT_MIN_WIRE_SIZE || len > CERT_MAX_WIRE_SIZE) {
      return { ok: false, reason: 'BAD_ITEM_LEN' };
    }
    if (off + len > body.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    certs[i] = body.slice(off, off + len);
    off += len;
  }

  if (off + 2 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const revCount = view.getUint16(off, false);
  off += 2;
  if (revCount > MAX_REV_WANTS) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  const expectedEnd = off + revCount * (2 + REVOCATION_SIZE);
  if (expectedEnd > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (expectedEnd < body.byteLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const revocations = new Array<Uint8Array>(revCount);
  for (let i = 0; i < revCount; i += 1) {
    const len = view.getUint16(off, false);
    off += 2;
    if (len !== REVOCATION_SIZE) {
      return { ok: false, reason: 'BAD_ITEM_LEN' };
    }
    revocations[i] = body.slice(off, off + len);
    off += len;
  }

  return { ok: true, body: { certs, revocations } };
}

export function encodeEntriesBody(body: EntriesBody): Uint8Array {
  if (body.entries.length > MAX_ENTRIES_PER_FRAME) {
    throw new RangeError(
      `ENTRIES count ${body.entries.length} exceeds max ${MAX_ENTRIES_PER_FRAME}`
    );
  }
  let totalLen = 3; // count u16 + more u8
  for (let i = 0; i < body.entries.length; i += 1) {
    const len = body.entries[i].byteLength;
    if (len < ENTRY_MIN_SIZE || len > ENTRY_MAX_SIZE) {
      throw new RangeError(`ENTRIES item length ${len} out of range`);
    }
    totalLen += 2 + len;
  }
  if (totalLen > MAX_FRAME_BODY) {
    throw new RangeError(`ENTRIES body ${totalLen} exceeds max ${MAX_FRAME_BODY}`);
  }

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = 0;

  view.setUint16(off, body.entries.length, false);
  off += 2;
  for (let i = 0; i < body.entries.length; i += 1) {
    const entry = body.entries[i];
    view.setUint16(off, entry.byteLength, false);
    off += 2;
    out.set(entry, off);
    off += entry.byteLength;
  }

  view.setUint8(off, body.more ? 1 : 0);
  return out;
}

export function encodeEntriesFrame(body: EntriesBody): Uint8Array {
  return wrapFrame(FrameType.ENTRIES, encodeEntriesBody(body));
}

export function decodeEntriesBody(body: Uint8Array): DecodeBodyResult<EntriesBody> {
  if (body.byteLength < 3 || body.byteLength > MAX_FRAME_BODY) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;

  const count = view.getUint16(off, false);
  off += 2;
  if (count > MAX_ENTRIES_PER_FRAME) {
    return { ok: false, reason: 'BAD_COUNT' };
  }
  if (off + count * (2 + ENTRY_MIN_SIZE) + 1 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const entries = new Array<Uint8Array>(count);
  for (let i = 0; i < count; i += 1) {
    if (off + 2 > body.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    const len = view.getUint16(off, false);
    off += 2;
    if (len < ENTRY_MIN_SIZE || len > ENTRY_MAX_SIZE) {
      return { ok: false, reason: 'BAD_ITEM_LEN' };
    }
    if (off + len + 1 > body.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    entries[i] = body.slice(off, off + len);
    off += len;
  }

  if (off + 1 > body.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (off + 1 < body.byteLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const moreByte = view.getUint8(off);
  if (moreByte !== 0 && moreByte !== 1) {
    return { ok: false, reason: 'BAD_FLAG' };
  }

  return { ok: true, body: { entries, more: moreByte === 1 } };
}

/**
 * Packs raw entries into one or more ENTRIES frames (max 64 KiB and max 512 entries per frame).
 */
export function encodeEntriesPages(
  rawEntries: readonly Uint8Array[],
  maxBody: number = MAX_FRAME_BODY
): Uint8Array[] {
  const limit = clampMaxBody(maxBody);
  if (rawEntries.length === 0) {
    return [encodeEntriesFrame({ entries: [], more: false })];
  }
  const frames: Uint8Array[] = [];
  let idx = 0;
  while (idx < rawEntries.length) {
    let used = 3; // count u16 + more u8
    const page: Uint8Array[] = [];
    while (
      idx < rawEntries.length &&
      page.length < MAX_ENTRIES_PER_FRAME &&
      used + 2 + rawEntries[idx].byteLength <= limit
    ) {
      page.push(rawEntries[idx]);
      used += 2 + rawEntries[idx].byteLength;
      idx += 1;
    }
    if (page.length === 0) {
      throw new RangeError(`Single entry of ${rawEntries[idx].byteLength} bytes cannot fit frame`);
    }
    frames.push(encodeEntriesFrame({ entries: page, more: idx < rawEntries.length }));
  }
  return frames;
}

/**
 * Wraps a single LogEntry in an ENTRIES frame (`more = 0`) for live push.
 */
export function entryToFrame(entry: LogEntry): Uint8Array {
  return encodeEntriesFrame({ entries: [entry.rawBytes], more: false });
}

export function encodeDoneFrame(): Uint8Array {
  return wrapFrame(FrameType.DONE, new Uint8Array(0));
}

export function decodeDoneBody(body: Uint8Array): DecodeBodyResult<null> {
  if (body.byteLength !== 0) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }
  return { ok: true, body: null };
}

/**
 * Decodes a full binary sync frame (6-byte header + typed body).
 * Never throws on untrusted bytes.
 */
export function decodeFrame(bytes: Uint8Array): DecodeFrameResult {
  if (bytes.byteLength > MAX_FRAME_SIZE) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  if (bytes.byteLength < FRAME_HEADER_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  const version = view.getUint8(1);
  const bodyLen = view.getUint32(2, false);

  if (version !== FRAME_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }
  if (
    type !== FrameType.SUMMARY &&
    type !== FrameType.WANT &&
    type !== FrameType.DIR &&
    type !== FrameType.ENTRIES &&
    type !== FrameType.DONE
  ) {
    return { ok: false, reason: 'BAD_TYPE' };
  }
  if (bodyLen > MAX_FRAME_BODY) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  const expectedTotal = FRAME_HEADER_SIZE + bodyLen;
  if (bytes.byteLength < expectedTotal) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (bytes.byteLength > expectedTotal) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const bodyBytes = bytes.subarray(FRAME_HEADER_SIZE, expectedTotal);

  switch (type) {
    case FrameType.SUMMARY: {
      const res = decodeSummaryBody(bodyBytes);
      return res.ok ? { ok: true, frame: { type, version, body: res.body } } : res;
    }
    case FrameType.WANT: {
      const res = decodeWantBody(bodyBytes);
      return res.ok ? { ok: true, frame: { type, version, body: res.body } } : res;
    }
    case FrameType.DIR: {
      const res = decodeDirBody(bodyBytes);
      return res.ok ? { ok: true, frame: { type, version, body: res.body } } : res;
    }
    case FrameType.ENTRIES: {
      const res = decodeEntriesBody(bodyBytes);
      return res.ok ? { ok: true, frame: { type, version, body: res.body } } : res;
    }
    case FrameType.DONE: {
      const res = decodeDoneBody(bodyBytes);
      return res.ok ? { ok: true, frame: { type, version } } : res;
    }
  }
}
