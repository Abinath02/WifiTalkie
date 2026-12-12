import { formatBytes, type FileRef } from '../../core/files';
import { AUTO_DOWNLOAD_MAX_BYTES, type FileStatus } from '../../services/fileTransfer';

export type FileAction = 'none' | 'download' | 'retry' | 'open';

export interface FileBubbleView {
  /** Short status line under a photo placeholder or a file name. */
  status: string;
  action: FileAction;
  /** 0..1 while downloading, else null. */
  progress: number | null;
}

/** What a file bubble shows for its ref, transfer status and stored URI (ADR-044). */
export function fileBubbleView(input: {
  ref: Pick<FileRef, 'size'>;
  isSelf: boolean;
  status: FileStatus | null;
  uri: string | null;
}): FileBubbleView {
  const size = formatBytes(input.ref.size);
  if (input.uri !== null || input.status?.state === 'complete') {
    return { status: size, action: 'open', progress: null };
  }
  const st = input.status?.state ?? null;
  if (st === 'downloading') {
    const p =
      input.status && input.status.total > 0 ? input.status.received / input.status.total : 0;
    return { status: `Downloading ${Math.round(p * 100)}%`, action: 'none', progress: p };
  }
  if (st === 'queued') return { status: 'Queued…', action: 'none', progress: 0 };
  if (st === 'waiting') {
    return { status: 'Waiting for a teammate who has it', action: 'retry', progress: null };
  }
  if (st === 'failed') return { status: 'Download failed', action: 'retry', progress: null };
  if (input.isSelf) return { status: 'Not on this phone', action: 'none', progress: null };
  if (input.ref.size > AUTO_DOWNLOAD_MAX_BYTES) {
    return { status: `Tap to download · ${size}`, action: 'download', progress: null };
  }
  return { status: 'Checking…', action: 'download', progress: null };
}

/** Display size for a photo inside a bubble of `maxWidth`, keeping its aspect ratio. */
export function photoBox(
  ref: Pick<FileRef, 'width' | 'height'>,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number } {
  if (ref.width <= 0 || ref.height <= 0) return { width: maxWidth, height: maxWidth * 0.75 };
  const scale = Math.min(maxWidth / ref.width, maxHeight / ref.height, 1);
  return {
    width: Math.max(80, Math.round(ref.width * scale)),
    height: Math.max(60, Math.round(ref.height * scale)),
  };
}
