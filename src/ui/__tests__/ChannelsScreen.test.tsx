import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

import type { EngineEventPayload } from '../../services/engine';
import { useEngineStore } from '../../state/useEngineStore';
import { ChannelsScreen } from '../screens/ChannelsScreen';

let mockActiveListener: ((event: EngineEventPayload) => void) | null = null;

jest.mock('@expo/vector-icons', () => ({
  Ionicons: () => null,
}));

jest.mock('../../services/engine', () => ({
  getEngineStatus: jest.fn(() => ({
    state: 'STOPPED',
    sinceMs: 1000,
    permissions: { recordAudio: false, postNotifications: true },
    batteryOptimizationIgnored: false,
    sdkInt: 35,
  })),
  startEngine: jest.fn(async () => ({ ok: true as const })),
  stopEngine: jest.fn(async () => ({ ok: true as const })),
  openBatterySettings: jest.fn(() => true),
  pingEngine: jest.fn(() => {
    if (mockActiveListener) {
      mockActiveListener({
        type: 'ping_ack',
        message: 'Engine bridge ready',
        platform: 'android',
        timestampMs: 1700000000000,
      });
    }
    return 'pong';
  }),
  subscribeToEngineEvents: jest.fn((listener: (event: EngineEventPayload) => void) => {
    mockActiveListener = listener;
    return {
      remove: () => {
        mockActiveListener = null;
      },
    };
  }),
}));

describe('ui/ChannelsScreen', () => {
  beforeEach(() => {
    mockActiveListener = null;
    useEngineStore.getState().reset();
  });

  it('renders empty state and displays pong and event when Test engine is pressed', async () => {
    const screen = await render(<ChannelsScreen />);

    expect(screen.getByText('No Active Channels')).toBeTruthy();
    expect(screen.queryByTestId('engine-ping-result')).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Test engine' }));

    expect(screen.getByText('pong')).toBeTruthy();
    expect(screen.getByText('ping_ack · android · Engine bridge ready')).toBeTruthy();
  });
});
