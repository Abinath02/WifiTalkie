/**
 * Photos and files on the web console (ADR-069): what a file message shows in the browser, and
 * what the browser sends with an upload. Shared by the laptop hub and a phone serving the
 * console. The bytes themselves go through the console server, never through here.
 */
import { encodeFileText, formatBytes, parseFileText, type FileRef } from '../core/files';
import { base64UrlDecode, bytesToUtf8Strict } from '../core/crypto/primitives';
import { fileBubbleView, type FileAction } from '../ui/components/fileView';

import type { PublicTimelineMessage } from './chat';
import type { FileStatus } from './fileTransfer';

export const CONSOLE_CAPTION_MAX = 2000;

/** A file message in the browser. `action` as on the phone: open, download, retry or none. */
export interface ConsoleFile {
  kind: FileRef['kind'];
  hash: string;
  name: string;
  caption: string;
  width: number;
  height: number;
  /** Size, or why it is not here yet. */
  status: string;
  action: FileAction;
}

/** The serving device's files. */
export interface ConsoleFileSource {
  status(hash: string): FileStatus | null;
  stored(hash: string): Promise<boolean>;
  /** False when even a small file of this message waits for a tap (ADR-068). */
  mayAutoDownload(claimedAtSec: number): Promise<boolean>;
  fetch(ref: FileRef, authorPeerHex: string | null): Promise<unknown>;
  /** A file from the browser is in the store and its message is sent. */
  sent(hash: string, size: number): void;
}

export async function consoleFile(
  src: ConsoleFileSource,
  m: Pick<PublicTimelineMessage, 'text' | 'isSelf' | 'claimedAt'>
): Promise<ConsoleFile | null> {
  const parsed = parseFileText(m.text);
  if (parsed === null) return null;
  const { ref, caption } = parsed;
  const stored = await src.stored(ref.hash);
  const found = src.status(ref.hash);
  const loading = !stored && found?.state === 'downloading';
  const view = fileBubbleView({
    ref,
    isSelf: m.isSelf,
    // The store decides what can be opened, not an old "complete".
    status: found?.state === 'complete' ? null : found,
    uri: stored ? ref.hash : null,
    auto: await src.mayAutoDownload(m.claimedAt),
  });
  return {
    kind: ref.kind,
    hash: ref.hash,
    name: ref.name,
    caption,
    width: ref.width,
    height: ref.height,
    // The browser hears about a new state, not about every part.
    status: loading
      ? 'Downloading…'
      : view.action === 'download'
        ? `Not loaded yet · ${formatBytes(ref.size)}`
        : view.status,
    action: view.action,
  };
}

/** Calls `onChange` when a file starts, waits or arrives, not for every part of it. */
export function watchFileStates(
  transfer: { subscribe(l: (hash: string, status: FileStatus) => void): () => void },
  onChange: () => void
): () => void {
  const last = new Map<string, FileStatus['state']>();
  return transfer.subscribe((hash, { state }) => {
    if (last.get(hash) === state) return;
    last.set(hash, state);
    onChange();
  });
}

/** The upload's `X-File-Meta` header: base64url JSON. */
export interface ConsoleUpload {
  roomId: number;
  kind: FileRef['kind'];
  name: string;
  mime: string;
  width: number;
  height: number;
  caption: string;
}

const ANY_MIME = 'application/octet-stream';

/** Null when it is not usable. Never throws. */
export function parseUploadMeta(header: string): ConsoleUpload | null {
  const bytes = base64UrlDecode(header);
  const json = bytes === null ? null : bytesToUtf8Strict(bytes);
  if (json === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const { roomId, kind, name, mime, caption } = o;
  if (typeof roomId !== 'number' || !Number.isInteger(roomId) || roomId < 1 || roomId > 255)
    return null;
  if (kind !== 'photo' && kind !== 'file') return null;
  if (typeof name !== 'string' || typeof caption !== 'string') return null;
  if (caption.length > CONSOLE_CAPTION_MAX) return null;
  const side = (n: unknown) =>
    typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 20_000 ? n : 0;
  const photo = kind === 'photo';
  const known = typeof mime === 'string' && /^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,60}$/i.test(mime);
  return {
    roomId,
    kind,
    name,
    // The page always sends photos as JPEG.
    mime: photo ? 'image/jpeg' : known ? mime : ANY_MIME,
    width: photo ? side(o.width) : 0,
    height: photo ? side(o.height) : 0,
    caption,
  };
}

/** Chat text of an uploaded file, null when it cannot be one. */
export function uploadText(
  meta: ConsoleUpload,
  put: { hash: string; size: number }
): string | null {
  const { kind, name, mime, width, height } = meta;
  try {
    return encodeFileText({ kind, name, mime, width, height, ...put }, meta.caption);
  } catch {
    return null;
  }
}
