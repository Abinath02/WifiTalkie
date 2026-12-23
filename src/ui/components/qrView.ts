import qrcode from 'qrcode-generator';

/** Code kinds and their text prefixes (core/identity/onboarding, core/account/card). */
export const QR_CODE_PREFIXES = {
  invite: 'WTINV1:',
  joinRequest: 'WTREQ1:',
  welcome: 'WTWEL1:',
  backup: 'WTB1:',
  loginCard: 'WTACC1:',
} as const;

export type QrCodeKind = keyof typeof QR_CODE_PREFIXES;

export interface QrMatrix {
  size: number;
  /** rows[y][x] true = dark module. */
  rows: boolean[][];
}

/**
 * QR matrix for `text` (byte mode, error correction L for the most capacity: codes are shown
 * on a screen, not printed). Null when the text does not fit in a version-40 QR.
 */
export function qrMatrix(text: string): QrMatrix | null {
  try {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    const size = qr.getModuleCount();
    const rows: boolean[][] = [];
    for (let y = 0; y < size; y += 1) {
      const row: boolean[] = [];
      for (let x = 0; x < size; x += 1) {
        row.push(qr.isDark(y, x));
      }
      rows.push(row);
    }
    return { size, rows };
  } catch {
    return null;
  }
}

/** Consecutive same-colour runs of one row: one view per run instead of one per module. */
export function rowRuns(row: readonly boolean[]): { dark: boolean; length: number }[] {
  const runs: { dark: boolean; length: number }[] = [];
  for (const dark of row) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.dark === dark) {
      last.length += 1;
    } else {
      runs.push({ dark, length: 1 });
    }
  }
  return runs;
}

/**
 * Checks a scanned QR payload: the trimmed text when it is the expected kind of code, else a
 * user-facing reason. Only the prefix is checked here; the code itself is verified on use.
 */
export function checkScannedCode(
  data: string,
  expected: QrCodeKind
): { ok: true; text: string } | { ok: false; message: string } {
  const text = data.trim();
  if (text.startsWith(QR_CODE_PREFIXES[expected])) {
    return { ok: true, text };
  }
  const other = (Object.keys(QR_CODE_PREFIXES) as QrCodeKind[]).find((k) =>
    text.startsWith(QR_CODE_PREFIXES[k])
  );
  if (other !== undefined) {
    return { ok: false, message: `That is ${KIND_LABEL[other]}, not ${KIND_LABEL[expected]}.` };
  }
  return { ok: false, message: 'Not a WifiTalkie code.' };
}

const KIND_LABEL: Record<QrCodeKind, string> = {
  invite: 'a team invite',
  joinRequest: 'a join request',
  welcome: 'a welcome code',
  backup: 'an admin key backup',
  loginCard: 'a login card',
};
