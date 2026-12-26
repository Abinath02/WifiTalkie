import { encodeFieldText } from '../../core/fields';
import { encodeSosText } from '../../core/sos';
import type { PublicTimelineMessage } from '../chat';
import { buildMessageAlert, MessageNotifier, type MessageAlert } from '../messageNotifier';

function msg(over: Partial<PublicTimelineMessage> & { id: string }): PublicTimelineMessage {
  return {
    roomId: 1,
    authorPeerId: 'ac697d9a00000000',
    authorName: 'Unit-3',
    isSelf: false,
    seq: 1,
    claimedAt: 100,
    text: 'hello',
    entryHashPrefix: over.id,
    ...over,
  };
}

function setup(initial: Record<number, PublicTimelineMessage[]>) {
  const rooms: Record<number, PublicTimelineMessage[]> = { ...initial };
  const posted: MessageAlert[] = [];
  const cancelAll = jest.fn();
  const n = new MessageNotifier({
    roomIds: async () => Object.keys(rooms).map(Number),
    latest: async (r) => rooms[r] ?? [],
    post: async (a) => {
      posted.push(a);
    },
    cancelAll,
  });
  return { n, rooms, posted, cancelAll };
}

describe('MessageNotifier (ADR-041)', () => {
  it('does nothing in the foreground', async () => {
    const { n, rooms, posted } = setup({ 1: [] });
    rooms[1] = [msg({ id: 'a' })];
    await n.timelineChanged();
    expect(posted).toEqual([]);
  });

  it('alerts only for messages from others that arrive after going to the background', async () => {
    const { n, rooms, posted } = setup({ 1: [msg({ id: 'old' })] });
    await n.enterBackground();
    expect(posted).toEqual([]);

    rooms[1] = [msg({ id: 'mine', isSelf: true, seq: 2 }), ...rooms[1]];
    await n.timelineChanged();
    expect(posted).toEqual([]);

    rooms[1] = [msg({ id: 'b', seq: 3, claimedAt: 101, text: 'contact north' }), ...rooms[1]];
    await n.timelineChanged();
    expect(posted).toEqual([{ key: 1, title: 'Ch 1 · Unit-3', text: 'contact north' }]);

    rooms[1] = [msg({ id: 'c', seq: 4, claimedAt: 102, text: 'moving' }), ...rooms[1]];
    await n.timelineChanged();
    expect(posted[1]).toEqual({ key: 1, title: 'Ch 1 · Unit-3', text: '2 new messages · moving' });
  });

  it('leaves SOS and "everybody out" to their own alarms (ADR-042, ADR-071)', async () => {
    const { n, rooms, posted } = setup({ 1: [] });
    await n.enterBackground();
    const id = '0000000a';
    rooms[1] = [
      msg({ id: 'a', text: encodeSosText({ kind: 'sos', reason: 'manual' }) }),
      msg({ id: 'b', text: encodeFieldText({ kind: 'out', id, why: 'Gas', meet: '' }) }),
    ];
    await n.timelineChanged();
    expect(posted).toEqual([]);
    rooms[1] = [msg({ id: 'c', text: encodeFieldText({ kind: 'outEnd', id }) }), ...rooms[1]];
    await n.timelineChanged();
    expect(posted[0].text).toMatch(/Evacuation ended/);
  });

  it('keeps one alert per channel and clears on foreground', async () => {
    const { n, rooms, posted, cancelAll } = setup({ 1: [], 2: [] });
    await n.enterBackground();
    rooms[2] = [msg({ id: 'x', roomId: 2, authorName: null, text: 'a\n  b' })];
    await n.timelineChanged();
    expect(posted).toEqual([{ key: 2, title: 'Ch 2 · ac697d9a', text: 'a b' }]);

    n.enterForeground();
    expect(cancelAll).toHaveBeenCalledTimes(1);
    rooms[2] = [msg({ id: 'y', roomId: 2 }), ...rooms[2]];
    await n.timelineChanged();
    expect(posted).toHaveLength(1);

    // Next time in the background, earlier messages count as read.
    await n.enterBackground();
    await n.timelineChanged();
    expect(posted).toHaveLength(1);
  });

  it('coalesces bursts of changes', async () => {
    const { n, rooms, posted } = setup({ 1: [] });
    await n.enterBackground();
    rooms[1] = [msg({ id: 'p' })];
    const first = n.timelineChanged();
    rooms[1] = [msg({ id: 'q', seq: 2, claimedAt: 101, text: 'two' }), ...rooms[1]];
    void n.timelineChanged();
    await first;
    await n.timelineChanged();
    expect(posted[posted.length - 1]).toEqual({
      key: 1,
      title: 'Ch 1 · Unit-3',
      text: '2 new messages · two',
    });
  });

  it('shortens long text', () => {
    const a = buildMessageAlert(3, 1, msg({ id: 'l', text: 'x'.repeat(300) }));
    expect(a.text.length).toBe(120);
    expect(a.text.endsWith('…')).toBe(true);
  });
});
