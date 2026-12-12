import { authorLabel, formatMessageTime, sendableText } from '../chatView';

describe('chatView', () => {
  it('shows only the time for today and the date otherwise', () => {
    const now = new Date(2026, 11, 12, 15, 30).getTime();
    const today = new Date(2026, 11, 12, 9, 5).getTime() / 1000;
    const earlier = new Date(2026, 11, 10, 23, 59).getTime() / 1000;
    expect(formatMessageTime(today, now)).toBe('09:05');
    expect(formatMessageTime(earlier, now)).toBe('10 Dec 23:59');
  });

  it('trims text and refuses empty or oversized messages', () => {
    expect(sendableText('  hi  ', 10)).toBe('hi');
    expect(sendableText('   ', 10)).toBeNull();
    expect(sendableText('é'.repeat(6), 10)).toBeNull(); // 12 bytes
    expect(sendableText('é'.repeat(5), 10)).toBe('é'.repeat(5));
  });

  it('labels authors', () => {
    expect(authorLabel({ isSelf: true, authorName: 'Cmdr-1', authorPeerId: 'ab' })).toBe('You');
    expect(authorLabel({ isSelf: false, authorName: 'Unit-3', authorPeerId: 'ab' })).toBe('Unit-3');
    expect(authorLabel({ isSelf: false, authorName: null, authorPeerId: 'ac697d9a05af31e0' })).toBe(
      'ac697d9a'
    );
  });
});
