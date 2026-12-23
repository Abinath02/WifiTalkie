import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { defaultSetup, EMPTY_FIELD_STATUS } from '../../core/fields';
import { useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { GuideScreen } from '../screens/GuideScreen';
import { SetupScreen } from '../screens/SetupScreen';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const mockPrefs = new Map<string, string>();
let mockBroken = false;
jest.mock('../../services/prefs', () => ({
  prefsStore: {
    get: async (k: string) => {
      if (mockBroken) throw new Error('disk');
      return mockPrefs.get(k) ?? null;
    },
    set: async (k: string, v: string | null) => {
      if (v === null) mockPrefs.delete(k);
      else mockPrefs.set(k, v);
      return true;
    },
  },
}));

const mockSwitches: Record<string, unknown> = {};
jest.mock('../../services/engine', () => ({
  getVoiceOptions: () => ({
    noiseSuppression: true,
    silenceTrim: true,
    vox: false,
    mlAvailable: false,
  }),
  setVoiceOptions: async (o: Record<string, boolean>) => {
    Object.assign(mockSwitches, o);
    return { noiseSuppression: true, silenceTrim: true, vox: false, mlAvailable: false, ...o };
  },
  setManDownEnabled: async (v: boolean) => {
    mockSwitches.manDown = v;
    return { ok: true };
  },
  setPowerSaver: async (v: boolean) => {
    mockSwitches.powerSaver = v;
    return { ok: true };
  },
}));

const mockWatcher = {
  refresh: jest.fn(async () => undefined),
  checkIn: jest.fn(async () => null),
  startRollCall: jest.fn(async () => null),
  endRollCall: jest.fn(async () => null),
  publishSite: jest.fn(async () => null),
};
jest.mock('../../services/linkSyncInstance', () => ({
  get fieldWatcher() {
    return mockWatcher;
  },
}));
jest.mock('../../state/useIdentityStore', () => {
  const { create } = jest.requireActual<typeof import('zustand')>('zustand');
  return { useIdentityStore: create(() => ({ publicState: null })) };
});
jest.mock('../../state/useEngineStore', () => ({
  useEngineStore: (sel: (s: { state: string }) => unknown) => sel({ state: 'RUNNING' }),
}));
jest.mock('../../state/useChatStore', () => ({
  useChatStore: (sel: (s: { sendText: () => Promise<boolean> }) => unknown) =>
    sel({ sendText: async () => true }),
}));

beforeEach(() => {
  mockPrefs.clear();
  mockBroken = false;
  useFieldStore.setState({
    loaded: false,
    setup: null,
    asking: false,
    checklist: null,
    status: EMPTY_FIELD_STATUS,
    members: [],
  });
  useIdentityStore.setState({ publicState: null });
});

describe('first-time questions screen', () => {
  it('asks once, stores the answers and sets the switches', async () => {
    await useFieldStore.getState().load();
    expect(useFieldStore.getState().asking).toBe(true);
    const ui = await render(<SetupScreen />);
    await fireEvent.press(ui.getByTestId('setup-field-forest'));
    await fireEvent.press(ui.getByTestId('setup-job-lead'));
    await fireEvent.press(ui.getByTestId('setup-noise-yes'));
    await fireEvent.press(ui.getByTestId('setup-back'));
    await fireEvent.press(ui.getByTestId('setup-noise-no'));
    await fireEvent.press(ui.getByTestId('setup-talk-yes'));
    await fireEvent.press(ui.getByTestId('setup-safety-yes'));
    await fireEvent.press(ui.getByTestId('setup-power-no'));
    await fireEvent.press(ui.getByTestId('setup-start'));
    await waitFor(() => expect(mockSwitches.powerSaver).toBe(false));
    expect(mockSwitches).toEqual({
      noiseSuppression: false,
      vox: true,
      manDown: true,
      powerSaver: false,
    });
    await useFieldStore.getState().load();
    expect(useFieldStore.getState().asking).toBe(false);
    expect(useFieldStore.getState().setup).toMatchObject({ fieldId: 'forest', actorId: 'lead' });
  });

  it('can be skipped and does not come back', async () => {
    await useFieldStore.getState().load();
    const ui = await render(<SetupScreen />);
    await fireEvent.press(ui.getByTestId('setup-skip'));
    await useFieldStore.getState().load();
    expect(useFieldStore.getState()).toMatchObject({ asking: false, setup: null, loaded: true });
  });

  it('opens the app when the stored answers cannot be read', async () => {
    mockBroken = true;
    await useFieldStore.getState().load();
    expect(useFieldStore.getState()).toMatchObject({ asking: false, loaded: true });
  });
});

describe('guide screen', () => {
  const boss = { peerIdHex: 'aa', name: 'Boss', isSelf: true, leads: true };

  it('works without a team, and shows first aid for the field', async () => {
    useFieldStore.setState({
      setup: defaultSetup('mine'),
    });
    const ui = await render(<GuideScreen />);
    expect(ui.getByText('Mine and tunnel')).toBeTruthy();
    expect(ui.getByText(/Create or join a team/)).toBeTruthy();
    await fireEvent.press(ui.getByTestId('check-tag'));
    expect(ui.getByText('Before you start: 1 of 8')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('guide-tab-aid'));
    await fireEvent.press(ui.getByTestId('aid-gas'));
    expect(ui.getByText('Warn everyone and get out to fresh air.')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('guide-tab-notes'));
    expect(ui.getByText(/not explosion-proof/)).toBeTruthy();
    await fireEvent.press(ui.getByTestId('guide-tab-survive'));
    await fireEvent.press(ui.getByTestId('guide-sos-light'));
    await fireEvent.press(ui.getByTestId('sos-light'));
    expect(ui.queryByTestId('sos-light')).toBeNull();
  });

  it('a leader starts a roll call and writes the site info; a member cannot', async () => {
    useIdentityStore.setState({ publicState: { status: 'admin' } as never });
    useFieldStore.setState({ members: [boss] });
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('headcount-roll'));
    expect(mockWatcher.startRollCall).toHaveBeenCalledTimes(1);
    await fireEvent.press(ui.getByTestId('checkin-help'));
    expect(mockWatcher.checkIn).toHaveBeenCalledWith('help');
    await fireEvent.press(ui.getByTestId('site-edit'));
    await fireEvent.changeText(ui.getByTestId('site-input-emergencyPhone'), '119');
    await fireEvent.changeText(ui.getByTestId('site-input-minutes'), '30');
    await fireEvent.press(ui.getByTestId('site-save'));
    await waitFor(() =>
      expect(mockWatcher.publishSite).toHaveBeenCalledWith(
        expect.objectContaining({ field: 'general', emergencyPhone: '119', checkInMin: 30 })
      )
    );
    await waitFor(() => expect(ui.queryByTestId('site-save')).toBeNull());

    await ui.unmount();
    useFieldStore.setState({ members: [{ ...boss, leads: false }] });
    const member = await render(<GuideScreen />);
    expect(member.queryByTestId('headcount-roll')).toBeNull();
    expect(member.queryByTestId('site-edit')).toBeNull();
  });
});
