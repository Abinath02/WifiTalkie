import { formatAgo, secondsLeft } from '../sosView';

describe('sosView', () => {
  it('formats how long ago', () => {
    expect(formatAgo(1000, 1030)).toBe('just now');
    expect(formatAgo(1000, 1000 + 61)).toBe('1 min ago');
    expect(formatAgo(1000, 1000 + 7300)).toBe('2 h ago');
    expect(formatAgo(1000, 900)).toBe('just now');
  });

  it('counts down whole seconds', () => {
    expect(secondsLeft(10_000, 0)).toBe(10);
    expect(secondsLeft(10_000, 9_001)).toBe(1);
    expect(secondsLeft(10_000, 12_000)).toBe(0);
  });
});
