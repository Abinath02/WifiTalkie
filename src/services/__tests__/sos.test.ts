import { encodeSosText, type SosMessageLike } from '../../core/sos';
import { buildSosAlarm, sendSosSignal, sosAlarmKey, SosWatcher } from '../sos';

function msg(over: Partial<SosMessageLike> & { text: string; id: string }): SosMessageLike {
  return {
    roomId: 1,
    authorPeerId: 'ac697d9a00',
    authorName: 'Unit-3',
    isSelf: false,
    seq: 1,
    claimedAt: 1000,
    entryHashPrefix: over.id,
    ...over,
  };
}

describe('SosWatcher (ADR-042)', () => {
  it('alarms once per SOS, publishes own SOS, and cancels on clear', async () => {
    const rooms: Record<number, SosMessageLike[]> = { 1: [], 2: [] };
    const posted: string[] = [];
    const cancelled: number[] = [];
    const published: { others: number; own: boolean }[] = [];
    const w = new SosWatcher({
      roomIds: async () => [1, 2],
      latest: async (r) => rooms[r],
      nowSec: () => 1100,
      onActive: (a) =>
        published.push({ others: a.filter((x) => !x.isSelf).length, own: a.some((x) => x.isSelf) }),
      postAlarm: async (a) => {
        posted.push(a.title);
      },
      cancelAlarm: (k) => cancelled.push(k),
    });

    rooms[2] = [msg({ id: 's1', roomId: 2, text: encodeSosText({ kind: 'sos', reason: 'fall' }) })];
    await w.refresh();
    await w.refresh();
    expect(posted).toEqual(['SOS: Unit-3']);

    rooms[1] = [
      msg({
        id: 'mine',
        authorPeerId: '5d795f28',
        isSelf: true,
        text: encodeSosText({ kind: 'sos', reason: 'manual' }),
      }),
    ];
    await w.refresh();
    expect(published[published.length - 1]).toEqual({ others: 1, own: true });
    expect(posted).toHaveLength(1); // no alarm for our own SOS

    rooms[2].push(
      msg({
        id: 'c1',
        roomId: 2,
        seq: 2,
        claimedAt: 1001,
        text: encodeSosText({ kind: 'clear', reason: 'manual' }),
      })
    );
    await w.refresh();
    expect(cancelled).toEqual([sosAlarmKey('ac697d9a00')]);
    expect(published[published.length - 1]).toEqual({ others: 0, own: true });
  });

  it('builds a readable alarm', () => {
    const a = buildSosAlarm({
      authorPeerId: 'ac697d9a00',
      authorName: null,
      isSelf: false,
      reason: 'mandown',
      claimedAt: 1,
      roomId: 2,
      entryHashPrefix: 'x',
    });
    expect(a.title).toBe('SOS: ac697d9a');
    expect(a.text).toContain('Man down');
    expect(a.text).toContain('Open WifiTalkie');
  });

  it('sends to every room and reports failures', async () => {
    const sent: [number, string][] = [];
    const after = jest.fn(async () => undefined);
    const res = await sendSosSignal(
      {
        roomIds: async () => [1, 2, 3],
        send: async (r, t) => {
          sent.push([r, t]);
          return r !== 3;
        },
        after,
      },
      'sos',
      'manual'
    );
    expect(res).toEqual({ sent: 2, failed: 1 });
    expect(sent.map((s) => s[0])).toEqual([1, 2, 3]);
    expect(after).toHaveBeenCalled();
  });
});
