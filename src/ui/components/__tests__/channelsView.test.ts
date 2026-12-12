import {
  channelRoomIds,
  deriveChannelChips,
  describeChannelEpochs,
  resolveSelectedRoom,
} from '../channelsView';

describe('channelsView', () => {
  it('sorts and dedupes room ids', () => {
    expect(channelRoomIds([{ roomId: 3 }, { roomId: 1 }, { roomId: 3 }])).toEqual([1, 3]);
  });

  it('keeps a stored channel the phone still holds', () => {
    expect(resolveSelectedRoom([1, 2, 3], 2)).toBe(2);
  });

  it('falls back to the first channel for a missing or unknown choice', () => {
    expect(resolveSelectedRoom([1, 2], null)).toBe(1);
    expect(resolveSelectedRoom([1, 2], 9)).toBe(1);
    expect(resolveSelectedRoom([], 2)).toBeNull();
  });

  it('marks the selected and busy channels', () => {
    const chips = deriveChannelChips({
      roomIds: [1, 2, 3],
      selected: 2,
      floors: [
        { roomId: 1, status: 'RECEIVING', holderShortIdHex: 'aa', priority: 0 },
        { roomId: 2, status: 'IDLE', holderShortIdHex: null, priority: null },
        { roomId: 3, status: 'TALKING', holderShortIdHex: 'bb', priority: 0 },
      ],
    });
    expect(chips).toEqual([
      { roomId: 1, label: 'Ch 1', selected: false, busy: true },
      { roomId: 2, label: 'Ch 2', selected: true, busy: false },
      { roomId: 3, label: 'Ch 3', selected: false, busy: true },
    ]);
  });

  it('describes channel key epochs', () => {
    expect(describeChannelEpochs([])).toBe('Room key epoch -');
    expect(describeChannelEpochs([{ roomId: 1, epoch: 4 }])).toBe('Room key epoch 4');
    expect(
      describeChannelEpochs([
        { roomId: 2, epoch: 1 },
        { roomId: 1, epoch: 4 },
      ])
    ).toBe('Channels: Ch 1 (key 4), Ch 2 (key 1)');
  });

  it('treats a channel without floor state as idle', () => {
    expect(deriveChannelChips({ roomIds: [4], selected: 4, floors: [] })[0].busy).toBe(false);
  });
});
