import { checkScannedCode, qrMatrix, rowRuns } from '../qrView';

describe('qrView (ADR-040)', () => {
  it('builds a square matrix with the three finder patterns', () => {
    const m = qrMatrix('WTINV1:abc');
    expect(m).not.toBeNull();
    if (!m) return;
    expect(m.rows).toHaveLength(m.size);
    expect(m.rows.every((r) => r.length === m.size)).toBe(true);
    // Finder pattern corners are dark: top-left, top-right, bottom-left.
    expect(m.rows[0][0]).toBe(true);
    expect(m.rows[0][m.size - 1]).toBe(true);
    expect(m.rows[m.size - 1][0]).toBe(true);
  });

  it('fits the largest welcome code (8 channels) and refuses oversize text', () => {
    // 8 grants x 214 B + cert ~ 2.1 kB -> ~2.8k base64url chars.
    const big = 'WTWEL1:' + 'A'.repeat(2800);
    const m = qrMatrix(big);
    expect(m).not.toBeNull();
    expect(m && m.size).toBeLessThanOrEqual(177);
    expect(qrMatrix('WTWEL1:' + 'A'.repeat(3000))).toBeNull();
  });

  it('merges a row into colour runs', () => {
    expect(rowRuns([true, true, false, true])).toEqual([
      { dark: true, length: 2 },
      { dark: false, length: 1 },
      { dark: true, length: 1 },
    ]);
    expect(rowRuns([])).toEqual([]);
  });

  it('accepts only the expected kind of code', () => {
    expect(checkScannedCode('  WTREQ1:xyz \n', 'joinRequest')).toEqual({
      ok: true,
      text: 'WTREQ1:xyz',
    });
    expect(checkScannedCode('WTINV1:xyz', 'welcome')).toEqual({
      ok: false,
      message: 'That is a team invite, not a welcome code.',
    });
    expect(checkScannedCode('WTB1:abc', 'backup')).toEqual({ ok: true, text: 'WTB1:abc' });
    expect(checkScannedCode('https://example.com', 'invite')).toEqual({
      ok: false,
      message: 'Not a WifiTalkie code.',
    });
  });
});
