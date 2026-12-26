import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { BlackboxSettings } from '../components/BlackboxSettings';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const START = new Date(2026, 11, 26, 14, 5, 12).getTime();
const mockBursts = ['1_1_1', '2_0_2'].map((id, n) => ({
  id,
  direction: n === 0 ? 'rx' : 'tx',
  roomId: 1,
  talkerShortIdHex: n === 0 ? 'bb' : 'aa',
  startMs: START + n * 60_000,
  durationMs: 3000,
  bytes: 900,
}));
const mockBox = {
  getEnabled: () => true,
  list: jest.fn(async () => ({ ok: true, bursts: mockBursts, totalBytes: 1800, maxBytes: 9000 })),
  play: jest.fn(async () => ({ ok: true })),
  stop: jest.fn(),
  playbackState: () => ({ playingId: null, positionMs: 0, durationMs: 0 }),
  share: jest.fn(async (): Promise<{ ok: boolean }> => ({ ok: true })),
};
jest.mock('../../services/engine', () => ({
  get nativeBlackbox() {
    return mockBox;
  },
}));
jest.mock('../../state/useMembersStore', () => ({
  useMembersStore: (sel: (s: object) => unknown) =>
    sel({ byShortId: { aa: { name: 'Boss' }, bb: { name: 'Ravi' } } }),
}));

beforeEach(() => jest.clearAllMocks());

const openPicker = async () => {
  const ui = await render(<BlackboxSettings />);
  await fireEvent.press(ui.getByTestId('blackbox-open'));
  await waitFor(() => ui.getByTestId('blackbox-share'));
  await fireEvent.press(ui.getByTestId('blackbox-share'));
  return ui;
};

describe('sharing recordings (ADR-075)', () => {
  it('chooses instead of playing, and shares what was chosen', async () => {
    const ui = await openPicker();
    expect(ui.getByTestId('blackbox-share-note')).toBeTruthy();
    expect(ui.queryByTestId('blackbox-delete-all')).toBeNull();
    await fireEvent.press(ui.getByTestId('blackbox-share-send'));
    expect(mockBox.share).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('blackbox-row-1_1_1'));
    await fireEvent.press(ui.getByTestId('blackbox-row-2_0_2'));
    await fireEvent.press(ui.getByTestId('blackbox-row-2_0_2'));
    expect(ui.getByText('Share (1)')).toBeTruthy();
    expect(mockBox.play).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('blackbox-share-send'));
    expect(mockBox.share).toHaveBeenCalledWith(
      [{ id: '1_1_1', label: '2026-12-26 14:05:12 Ravi, Ch 1' }],
      'Radio 2026-12-26 14-05.ogg'
    );
    await waitFor(() => expect(ui.queryByTestId('blackbox-share-note')).toBeNull());
    await fireEvent.press(ui.getByTestId('blackbox-row-1_1_1'));
    expect(mockBox.play).toHaveBeenCalledWith('1_1_1');
  });

  it('takes all, and says so when it did not work', async () => {
    mockBox.share.mockResolvedValueOnce({ ok: false });
    const ui = await openPicker();
    await fireEvent.press(ui.getByTestId('blackbox-share-all'));
    await fireEvent.press(ui.getByText('Share (2)'));
    await waitFor(() => ui.getAllByText('The recordings could not be shared.'));
    expect(ui.getByText('Share (2)')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('blackbox-share-cancel'));
    expect(ui.queryByTestId('blackbox-share-note')).toBeNull();
  });
});
