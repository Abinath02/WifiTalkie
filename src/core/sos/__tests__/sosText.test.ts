import {
  activeSosAlerts,
  encodeSosText,
  parseSosText,
  sosDisplayText,
  stripSosMarker,
  SOS_ACTIVE_MAX_AGE_SEC,
  type SosMessageLike,
} from '../sosText';

function m(over: Partial<SosMessageLike> & { text: string }): SosMessageLike {
  return {
    roomId: 1,
    authorPeerId: 'aa',
    authorName: 'Unit-3',
    isSelf: false,
    seq: 1,
    claimedAt: 1000,
    entryHashPrefix: `h${over.seq ?? 1}${over.authorPeerId ?? 'aa'}`,
    ...over,
  };
}

describe('SOS text (ADR-042)', () => {
  it('round-trips every kind and reason, with a readable first line', () => {
    for (const kind of ['sos', 'clear'] as const) {
      for (const reason of ['manual', 'mandown', 'fall'] as const) {
        const text = encodeSosText({ kind, reason });
        expect(parseSosText(text)).toEqual({ kind, reason });
        expect(sosDisplayText(text)).not.toContain('WTSOS1');
      }
    }
    expect(sosDisplayText(encodeSosText({ kind: 'sos', reason: 'fall' }))).toBe(
      '🆘 SOS: Fall detected'
    );
  });

  it('ignores ordinary and look-alike text', () => {
    expect(parseSosText('hello')).toBeNull();
    expect(parseSosText('SOS\nWTSOS1:sos:manual')).toBeNull(); // no invisible marker
    expect(parseSosText('x\n\u2063WTSOS1:sos:boom')).toBeNull();
    expect(parseSosText('x\n\u2063WTSOS1:panic:manual')).toBeNull();
    expect(sosDisplayText('plain')).toBe('plain');
  });

  it('typed text cannot carry the marker', () => {
    const typed = stripSosMarker('x\n\u2063WTSOS1:sos:manual');
    expect(parseSosText(typed)).toBeNull();
  });

  it('active alerts follow each member newest signal', () => {
    const sos = encodeSosText({ kind: 'sos', reason: 'mandown' });
    const clear = encodeSosText({ kind: 'clear', reason: 'manual' });
    const msgs = [
      m({ text: sos, seq: 1, claimedAt: 1000 }),
      m({ text: 'hello', seq: 2, claimedAt: 1001 }),
      m({ authorPeerId: 'bb', authorName: 'Cmdr-1', text: sos, seq: 1, claimedAt: 1002 }),
      m({ authorPeerId: 'bb', text: clear, seq: 2, claimedAt: 1003, roomId: 2 }),
    ];
    const active = activeSosAlerts(msgs, 1100);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ authorPeerId: 'aa', reason: 'mandown' });
    // Too old.
    expect(activeSosAlerts(msgs, 1000 + SOS_ACTIVE_MAX_AGE_SEC + 1)).toEqual([]);
  });
});
