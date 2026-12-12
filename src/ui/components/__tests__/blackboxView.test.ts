import type { EngineBlackboxBurst } from '../../../services/engine';
import { blackboxRows, formatBlackboxUsage, formatClipDuration } from '../blackboxView';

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
