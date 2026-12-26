import type { EngineBlackboxBurst } from '../../../services/engine';
import {
  SHARE_MAX,
  blackboxRows,
  formatBlackboxUsage,
  formatClipDuration,
  shareRequest,
} from '../blackboxView';

jest.mock('../../../services/engine', () => ({}));

const burst = (over: Partial<EngineBlackboxBurst>): EngineBlackboxBurst => ({
  id: '1_1_1',
  direction: 'rx',
  roomId: 1,
  talkerShortIdHex: 'ac697d9a01020304',
  startMs: new Date(2026, 11, 12, 14, 5).getTime(),
  durationMs: 7_200,
  bytes: 3000,
  ...over,
});

describe('blackboxView', () => {
  it('formats durations and usage', () => {
    expect(formatClipDuration(0)).toBe('0:00');
    expect(formatClipDuration(7_200)).toBe('0:07');
    expect(formatClipDuration(90_000)).toBe('1:30');
    expect(formatBlackboxUsage(1_258_291, 64 * 1024 * 1024)).toBe('1.2 MB of 64.0 MB used');
  });

  it('shares the picked ones oldest first, with names and full times (ADR-075)', () => {
    const at = (h: number, m: number, s: number) => new Date(2026, 11, 5, h, m, s).getTime();
    const bursts = [
      burst({ id: 'c', startMs: at(14, 7, 0) }),
      burst({ id: 'b', startMs: at(14, 6, 30), direction: 'tx', talkerShortIdHex: 'AA' }),
      burst({ id: 'a', startMs: at(9, 5, 3), roomId: 2, talkerShortIdHex: 'ffffffff00000000' }),
    ];
    const names = (h: string) => (h === 'AA' ? 'Boss' : null);
    expect(shareRequest(bursts, new Set(), names)).toBeNull();
    expect(shareRequest(bursts, new Set(['gone']), names)).toBeNull();
    expect(shareRequest(bursts, new Set(['b', 'a']), names)).toEqual({
      name: 'Radio 2026-12-05 09-05.ogg',
      parts: [
        { id: 'a', label: '2026-12-05 09:05:03 ffffffff, Ch 2' },
        { id: 'b', label: '2026-12-05 14:06:30 Boss, Ch 1' },
      ],
    });
    const many = Array.from({ length: SHARE_MAX + 5 }, (_, n) => burst({ id: `x${n}` }));
    expect(shareRequest(many, new Set(many.map((b) => b.id)), names)?.parts).toHaveLength(
      SHARE_MAX
    );
  });

  it('labels rows newest first with talker names', () => {
    const now = new Date(2026, 11, 12, 18, 0).getTime();
    const names: Record<string, string> = { ac697d9a01020304: 'Unit-3' };
    const rows = blackboxRows(
      [
        burst({ id: 'a', startMs: new Date(2026, 11, 12, 14, 5).getTime() }),
        burst({
          id: 'b',
          direction: 'tx',
          roomId: 2,
          startMs: new Date(2026, 11, 12, 15, 0).getTime(),
        }),
        burst({
          id: 'c',
          talkerShortIdHex: 'ffffffff00000000',
          startMs: new Date(2026, 11, 11, 9, 30).getTime(),
        }),
      ],
      { nowMs: now, nameForShortId: (h) => names[h] ?? null }
    );
    expect(rows.map((r) => r.id)).toEqual(['b', 'a', 'c']);
    expect(rows[0]).toMatchObject({ talker: 'You', isSelf: true, detail: 'Ch 2 · 15:00 · 0:07' });
    expect(rows[1]).toMatchObject({ talker: 'Unit-3', detail: 'Ch 1 · 14:05 · 0:07' });
    expect(rows[2]).toMatchObject({ talker: 'ffffffff', detail: 'Ch 1 · 11 Dec 09:30 · 0:07' });
  });
});
