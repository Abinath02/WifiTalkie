import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

import type { EngineEventPayload } from '../../services/engine';
import { startEngineEvents, useEngineStore } from '../../state/useEngineStore';
import { ChannelsScreen } from '../screens/ChannelsScreen';

const mockListeners = new Set<(event: EngineEventPayload) => void>();

jest.mock('@expo/vector-icons', () => ({
  Ionicons: () => null,
}));

jest.mock('../../state/useMembersStore', () => ({
  useMembersStore: (selector: (s: { byShortId: Record<string, never> }) => unknown) =>
    selector({ byShortId: {} }),
  startMembersAutoRefresh: () => () => undefined,
}));

jest.mock('../../services/devNetHelpers', () => ({
  setupDevEngineIdentity: jest.fn(async () => ({
    ok: true as const,
    identity: {
      peerIdHex: '11'.repeat(32),
      shortIdHex: '11'.repeat(8),
      teamIdHex: '22'.repeat(32),
    },
  })),
  installRandomDevRoomKey: jest.fn(async () => ({
    ok: true,
    label: 'random r=1 e=0',
    fingerprintHex: 'aabbccdd',
    roomId: 1,
    keyEpoch: 0,
  })),
  installDevVectorRoomKeys: jest.fn(async () => ({
    ok: true,
    loadedCount: 20,
    fingerprintHex: '11223344',
  })),
  runDevStartStopCycles: jest.fn(async () => ({ ok: true, completed: 10 })),
}));

const emptyNetSnap = () => ({
  running: false,
  discoveryActive: false,
  udpPort: 0,
  tcpPort: 0,
  boundAddress: null,
  instanceName: null,
  schedulerWakeups: 0,
  peers: [],
  floors: [],
  stats: {
    rxOk: 0,
    rxDropped: {},
    txVoicePackets: 0,
    txFloorPackets: 0,
    txDatagramsSent: 0,
    txSendErrors: 0,
    txNoKeyDrops: 0,
    addressMismatches: 0,
    sessionRotations: 0,
    peerCount: 0,
    replayTableSize: 0,
    subkeyCacheSize: 0,
  },
  tcpStats: {
    activeLinks: 0,
    handshakeLinks: 0,
    acceptedTotal: 0,
    rejectedLinkCap: 0,
    rejectedHandshakeCap: 0,
    closedFatal: 0,
    closedTimeout: 0,
    framesAssembled: 0,
  },
});

jest.mock('../../services/engine', () => ({
  createEmptyNetSnapshot: () => emptyNetSnap(),
  getEngineNetSnapshot: jest.fn(() => emptyNetSnap()),
  getEngineStatus: jest.fn(() => ({
    state: 'STOPPED',
    sinceMs: 1000,
    permissions: {
      recordAudio: false,
      postNotifications: true,
      nearbyWifiDevices: true,
      localNetwork: true,
    },
    batteryOptimizationIgnored: false,
    sdkInt: 36,
  })),
  startEngine: jest.fn(async () => ({ ok: true as const })),
  stopEngine: jest.fn(async () => ({ ok: true as const })),
  startEngineDiscovery: jest.fn(async () => ({ ok: true as const })),
  stopEngineDiscovery: jest.fn(async () => ({ ok: true as const })),
  devEnginePttDown: jest.fn(async () => ({ ok: true as const })),
  devEnginePttUp: jest.fn(async () => ({ ok: true as const })),
  devEngineSendFloorTest: jest.fn(async () => ({ ok: true as const })),
  openBatterySettings: jest.fn(() => true),
  getListenRoom: jest.fn(() => null),
  setListenRoom: jest.fn(async () => ({ ok: true as const })),
  getVoiceOptions: jest.fn(() => ({
    noiseSuppression: true,
    silenceTrim: true,
    vox: false,
    mlAvailable: false,
  })),
  setVoiceOptions: jest.fn(async () => null),
  pingEngine: jest.fn(() => {
    for (const listener of mockListeners) {
      listener({
        type: 'ping_ack',
        message: 'Engine bridge ready',
        platform: 'android',
        timestampMs: 1700000000000,
      });
    }
    return 'pong';
  }),
  subscribeToEngineEvents: jest.fn((listener: (event: EngineEventPayload) => void) => {
    mockListeners.add(listener);
    return { remove: () => mockListeners.delete(listener) };
  }),
}));

describe('ui/ChannelsScreen', () => {
  beforeEach(() => {
    mockListeners.clear();
    useEngineStore.getState().reset();
  });

  it('renders empty state and displays pong and event when Test engine is pressed', async () => {
    const stop = startEngineEvents(); // App.tsx does this for all screens
    const screen = await render(<ChannelsScreen />);

    expect(screen.getByText('No Active Channels')).toBeTruthy();
    expect(screen.queryByTestId('engine-ping-result')).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Test engine' }));

    expect(screen.getByText('pong')).toBeTruthy();
    expect(screen.getByText('ping_ack · android · Engine bridge ready')).toBeTruthy();
    const before = mockListeners.size;
    stop();
    expect(mockListeners.size).toBe(before - 1);
  });
});
