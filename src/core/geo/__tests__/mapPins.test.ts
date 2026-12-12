import { collectPins, encodePinText, formatAge, formatDistance, formatLatLon } from '../index';

const msg = (id: string, at: number, text: string, isSelf = false) => ({
  entryHashPrefix: id,
  authorName: isSelf ? null : 'Unit-3',
  isSelf,
  claimedAt: at,
  text,
});

describe('collectPins', () => {
  it('keeps only pins, newest first, up to max', () => {
    const list = [
      msg('a', 1, encodePinText({ lat: 1, lon: 2, label: 'Old' })),
      msg('b', 3, 'hello'),
      msg('c', 5, encodePinText({ lat: 3, lon: 4, label: 'New' }), true),
      msg('d', 4, encodePinText({ lat: 5, lon: 6, label: 'Mid' })),
    ];
    const pins = collectPins(list);
    expect(pins.map((p) => p.label)).toEqual(['New', 'Mid', 'Old']);
    expect(pins[0].author).toBe('You');
    expect(pins[1].author).toBe('Unit-3');
    expect(collectPins(list, 2)).toHaveLength(2);
  });

  it('formats coordinates without negative zero', () => {
    expect(formatLatLon(40.412041, -0.000001)).toBe('40.41204, 0.00000');
    expect(formatLatLon(-9.5, 80.123456)).toBe('-9.50000, 80.12346');
  });

  it('formats distance and age', () => {
    expect(formatDistance(8.4)).toBe('8 m');
    expect(formatDistance(1234)).toBe('1.2 km');
    expect(formatDistance(23_400)).toBe('23 km');
    expect(formatAge(3000)).toBe('now');
    expect(formatAge(42_000)).toBe('42 s ago');
    expect(formatAge(190_000)).toBe('3 min ago');
  });
});
