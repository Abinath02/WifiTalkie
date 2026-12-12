/**
 * File and photo messages (ADR-044). Like SOS (ADR-042) they ride in the signed chat log as
 * CHAT_TEXT entries: a readable first part ("📷 Photo", a caption) and a last marker line that
 * starts with the invisible separator U+2063, which the composer strips. The marker carries the
 * SHA-256 of the bytes, so the signed entry pins exactly which file the author sent; the bytes
 * travel separately over the FILES link channel and are checked against that hash.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToUtf8Strict,
  utf8ToBytes,
} from '../crypto/primitives';
import { SOS_MARKER_CHAR } from '../sos/sosText';

const MARKER_PREFIX = `${SOS_MARKER_CHAR}WTFILE1:`;

/** Largest file the app sends or accepts. */
export const FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Longest file name kept in the marker (characters). */
export const FILE_NAME_MAX_CHARS = 80;

export type FileKind = 'photo' | 'file';

export interface FileRef {
  kind: FileKind;
  /** SHA-256 of the bytes, 64 lowercase hex chars. */
  hash: string;
  size: number;
  mime: string;
  name: string;
  /** Pixel size for photos (0 when unknown). */
  width: number;
  height: number;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

export function isBlobHash(hash: string): boolean {
  return HASH_RE.test(hash);
}

function b64urlEncode(text: string): string {
  return base64UrlEncode(utf8ToBytes(text));
}

function b64urlDecode(text: string): string | null {
  const bytes = base64UrlDecode(text);
  return bytes === null ? null : bytesToUtf8Strict(bytes);
}
/** Keeps a name short, on one line and without path separators. */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const flat = base.replace(/[\u0000-\u001f\u007f⁣]/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= FILE_NAME_MAX_CHARS) return flat.length > 0 ? flat : 'file';
  return chars.slice(0, FILE_NAME_MAX_CHARS).join('');
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileHeadline(ref: Pick<FileRef, 'kind' | 'name' | 'size'>): string {
  return ref.kind === 'photo'
    ? `📷 Photo (${formatBytes(ref.size)})`
    : `📎 ${ref.name} (${formatBytes(ref.size)})`;
}

/** Chat text for a file message. `caption` is the user's own text (marker char stripped). */
export function encodeFileText(ref: FileRef, caption = ''): string {
  if (!isBlobHash(ref.hash)) throw new RangeError('hash must be 64 lowercase hex chars');
  if (!Number.isInteger(ref.size) || ref.size <= 0 || ref.size > FILE_MAX_BYTES) {
    throw new RangeError('size out of range');
  }
  if (!MIME_RE.test(ref.mime)) throw new RangeError('bad mime type');
  const cap = caption.split(SOS_MARKER_CHAR).join('').trim();
  const human = cap.length > 0 ? `${fileHeadline(ref)}\n${cap}` : fileHeadline(ref);
  const fields = [
    ref.kind,
    ref.hash,
    ref.size,
    ref.mime,
    Math.max(0, Math.round(ref.width)),
    Math.max(0, Math.round(ref.height)),
    b64urlEncode(cleanFileName(ref.name)),
  ];
  return `${human}\n${MARKER_PREFIX}${fields.join(':')}`;
}

export interface ParsedFileText {
  ref: FileRef;
  /** The sender's caption, or '' when none. */
  caption: string;
}

/** The file in a chat message, or null for anything else. Never throws. */
export function parseFileText(text: string): ParsedFileText | null {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  if (i < 0) return null;
  const parts = text.slice(i + 1 + MARKER_PREFIX.length).split(':');
  if (parts.length !== 7) return null;
  const [kind, hash, sizeS, mime, wS, hS, nameB64] = parts;
  if (kind !== 'photo' && kind !== 'file') return null;
  if (!isBlobHash(hash) || !MIME_RE.test(mime)) return null;
  const size = Number(sizeS);
  const width = Number(wS);
  const height = Number(hS);
  if (!/^\d+$/.test(sizeS) || size <= 0 || size > FILE_MAX_BYTES) return null;
  if (!/^\d+$/.test(wS) || !/^\d+$/.test(hS)) return null;
  const name = b64urlDecode(nameB64);
  if (name === null) return null;
  const human = text.slice(0, i);
  const nl = human.indexOf('\n');
  const caption = nl < 0 ? '' : human.slice(nl + 1);
  return {
    ref: { kind, hash, size, mime, width, height, name: cleanFileName(name) },
    caption,
  };
}

/** Text for notifications and old previews: headline and caption, no marker. */
export function fileDisplayText(text: string): string {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  return i < 0 ? text : text.slice(0, i);
}
