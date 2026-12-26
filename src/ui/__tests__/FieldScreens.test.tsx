import React from 'react';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';

import {
  defaultSetup,
  EMPTY_FIELD_STATUS,
  type Casualty,
  type Danger,
  type Job,
  type RollCall,
  type Supply,
  type Trip,
} from '../../core/fields';
import { useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { useMapStore } from '../../state/useMapStore';
import { useStormStore } from '../../state/useStormStore';
import { EvacuationAlert } from '../components/EvacuationCards';
import { FieldPromptCard } from '../components/FieldPromptCard';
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
  startEvacuation: jest.fn(async () => null),
  endEvacuation: jest.fn(async () => null),
  silence: jest.fn(),
  publishSite: jest.fn(async () => null),
  startTrip: jest.fn(async () => null),
  extendTrip: jest.fn(async () => null),
  endTrip: jest.fn(async () => null),
  reportDanger: jest.fn(async () => null),
  endDanger: jest.fn(async () => null),
  askJob: jest.fn(async () => null),
  moveJob: jest.fn(async () => null),
  saveSupply: jest.fn(async () => null),
  removeSupply: jest.fn(async () => null),
  askForSupply: jest.fn(async () => null),
  reportHurt: jest.fn(async () => null),
  checkHurt: jest.fn(async () => null),
  closeHurt: jest.fn(async () => null),
  report: jest.fn(async (): Promise<string | null> => 'REPORT TEXT'),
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
  useMapStore.setState({ own: null, team: [] });
  useStormStore.getState().clear();
  jest.clearAllMocks();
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

describe('off duty (ADR-064)', () => {
  const boss = { peerIdHex: 'aa', name: 'Boss', isSelf: true, leads: true };
  const now = () => Math.floor(Date.now() / 1000);
  const withCheckIn = (checkInMin: number, state: 'ok' | 'off', agoSec: number) => {
    useIdentityStore.setState({ publicState: { status: 'admin' } as never });
    useFieldStore.setState({
      setup: defaultSetup('mine'),
      members: [boss],
      status: {
        ...EMPTY_FIELD_STATUS,
        lastCheckIn: new Map([['aa', { state, at: now() - agoSec }]]),
        site: {
          by: 'Boss',
          at: 1,
          site: {
            field: 'mine',
            emergencyPhone: '',
            meetingPoint: '',
            medical: '',
            notes: '',
            checkInMin,
          },
        },
      },
    });
  };

  it('is offered with a check-in time, on the guide and when a check-in is due', async () => {
    withCheckIn(30, 'ok', 3600);
    const ui = await render(<FieldPromptCard />);
    expect(ui.getByText('Time to check in')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('checkin-off'));
    expect(mockWatcher.checkIn).toHaveBeenCalledWith('off');
    await ui.unmount();
    const guide = await render(<GuideScreen />);
    expect(guide.getByTestId('checkin-off')).toBeTruthy();
  });

  it('is gone afterwards, and without a check-in time', async () => {
    withCheckIn(30, 'off', 3600);
    const prompt = await render(<FieldPromptCard />);
    expect(prompt.queryByTestId('field-prompt')).toBeNull();
    await prompt.unmount();
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('checkin-off')).toBeNull();
    expect(ui.getByTestId('headcount-summary').props.children[0]).toBe('0 of 1 OK · 1 off duty');
    await ui.unmount();
    withCheckIn(0, 'ok', 3600);
    const none = await render(<GuideScreen />);
    expect(none.queryByTestId('checkin-off')).toBeNull();
  });
});

describe('in/out board (ADR-063)', () => {
  const boss = { peerIdHex: 'aa', name: 'Boss', isSelf: true, leads: true };
  const now = () => Math.floor(Date.now() / 1000);
  const trip = (over: Partial<Trip>): Trip => ({
    id: '0000000a',
    peerIdHex: 'bb',
    name: 'Ravi',
    isSelf: false,
    place: 'Level 3',
    people: 2,
    startedAt: now() - 7200,
    backAt: now() + 3600,
    ...over,
  });
  const withTrips = (trips: Trip[], leads = true) => {
    useIdentityStore.setState({ publicState: { status: 'admin' } as never });
    useFieldStore.setState({
      setup: defaultSetup('mine'),
      members: [{ ...boss, leads }],
      status: { ...EMPTY_FIELD_STATUS, trips },
    });
  };

  it('is not there without a team', async () => {
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('trip-card')).toBeNull();
  });

  it('sends place, people and return time', async () => {
    withTrips([]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByText('Who is below')).toBeTruthy();
    expect(ui.getByTestId('trip-summary').props.children).toBe('Nobody');
    await fireEvent.press(ui.getByTestId('trip-open'));
    await fireEvent.changeText(ui.getByTestId('trip-place'), 'Level 5');
    await fireEvent.press(ui.getByTestId('trip-people-minus-1'));
    await fireEvent.press(ui.getByTestId('trip-people-plus-1'));
    await fireEvent.press(ui.getByTestId('trip-people-plus-1'));
    await fireEvent.press(ui.getByTestId('trip-min-60'));
    const before = now();
    await fireEvent.press(ui.getByTestId('trip-start'));
    expect(mockWatcher.startTrip).toHaveBeenCalledTimes(1);
    const [place, people, backAt] = mockWatcher.startTrip.mock.calls[0] as unknown as [
      string,
      number,
      number,
    ];
    expect([place, people]).toEqual(['Level 5', 3]);
    expect(backAt - before - 3600).toBeLessThanOrEqual(2);
    await waitFor(() => expect(ui.queryByTestId('trip-start')).toBeNull());

    // The next trip starts empty.
    await fireEvent.press(ui.getByTestId('trip-open'));
    expect(ui.getByTestId('trip-place').props.value).toBe('');
    expect(ui.getByTestId('trip-people-value').props.children).toBe('1');
  });

  it('a leader closes the trip of someone else with two taps, a member cannot', async () => {
    withTrips([trip({ backAt: now() - 600 })]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('trip-summary').props.children).toBe('2 people · 1 late');
    expect(ui.getByText(/late by 10 min/)).toBeTruthy();
    await fireEvent.press(ui.getByTestId('trip-close-0000000a'));
    expect(mockWatcher.endTrip).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('trip-close-0000000a'));
    expect(mockWatcher.endTrip).toHaveBeenCalledWith('0000000a');
    await ui.unmount();
    withTrips([trip({})], false);
    const member = await render(<GuideScreen />);
    expect(member.getByTestId('trip-0000000a')).toBeTruthy();
    expect(member.queryByTestId('trip-close-0000000a')).toBeNull();
  });

  it('asks on the talk screen when the own trip is late', async () => {
    withTrips([trip({ isSelf: true, backAt: now() + 60 })]);
    const early = await render(<FieldPromptCard />);
    expect(early.queryByTestId('field-prompt')).toBeNull();
    await early.unmount();
    withTrips([trip({ isSelf: true, backAt: now() - 60 })]);
    const ui = await render(<FieldPromptCard />);
    expect(ui.getByText('Are you back from Level 3?')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('trip-more'));
    expect(mockWatcher.extendTrip).toHaveBeenCalledWith(30);
    await fireEvent.press(ui.getByTestId('trip-back'));
    expect(mockWatcher.endTrip).toHaveBeenCalledWith();
  });
});

describe('danger board (ADR-065)', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const danger = (over: Partial<Danger>): Danger => ({
    id: '0000000d',
    peerIdHex: 'bb',
    name: 'Ravi',
    isSelf: false,
    what: 'Gas',
    place: 'Shaft 2',
    level: 'stop',
    at: now() - 3 * 86_400,
    fixed: null,
    ...over,
  });
  const trip: Trip = {
    id: '0000000a',
    peerIdHex: 'aa',
    name: 'Boss',
    isSelf: true,
    place: 'shaft 2, east',
    people: 2,
    startedAt: now() - 60,
    backAt: now() + 3600,
  };
  const withDangers = (dangers: Danger[], trips: Trip[] = [], leads = true) => {
    useIdentityStore.setState({ publicState: { status: 'admin' } as never });
    useFieldStore.setState({
      setup: defaultSetup('mine'),
      members: [{ peerIdHex: 'aa', name: 'Boss', isSelf: true, leads }],
      status: { ...EMPTY_FIELD_STATUS, dangers, trips },
    });
  };

  it('is not there without a team', async () => {
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('danger-card')).toBeNull();
    expect(ui.queryByTestId('report-card')).toBeNull();
  });

  it('warns the team with a tapped word, a place and "keep out"', async () => {
    withDangers([], [], false);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('danger-summary').props.children).toBe('No open dangers reported');
    await fireEvent.press(ui.getByTestId('danger-open'));
    await fireEvent.press(ui.getByTestId('danger-send'));
    expect(mockWatcher.reportDanger).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByText('Loose rock'));
    await fireEvent.changeText(ui.getByTestId('danger-place'), 'Level 3');
    await fireEvent.press(ui.getByTestId('danger-level-stop'));
    await fireEvent.press(ui.getByTestId('danger-send'));
    expect(mockWatcher.reportDanger).toHaveBeenCalledWith('Loose rock', 'Level 3', 'stop');
    await waitFor(() => expect(ui.queryByTestId('danger-send')).toBeNull());
  });

  it('shows who is there; a leader closes it with two taps, another member cannot', async () => {
    withDangers([danger({})], [trip]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('danger-summary').props.children).toBe('1 open · 1 keep out');
    expect(ui.getByText('Shaft 2 · Ravi, 3 days ago')).toBeTruthy();
    expect(ui.getByText('There now: Boss (2 people)')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('danger-close-0000000d'));
    expect(mockWatcher.endDanger).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('danger-close-0000000d'));
    expect(mockWatcher.endDanger).toHaveBeenCalledWith('0000000d');
    await ui.unmount();
    withDangers([danger({}), danger({ id: '0000000e', isSelf: true })], [], false);
    const member = await render(<GuideScreen />);
    expect(member.queryByTestId('danger-close-0000000d')).toBeNull();
    expect(member.getByTestId('danger-close-0000000e')).toBeTruthy();
  });

  it('warns while a trip to that place is planned', async () => {
    withDangers([danger({}), danger({ id: '0000000e', place: '', what: 'Storm', level: 'care' })]);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('trip-open'));
    expect(ui.queryByTestId('trip-danger-0000000d')).toBeNull();
    expect(ui.getByText('⚠️ Danger: Storm · whole site')).toBeTruthy();
    await fireEvent.changeText(ui.getByTestId('trip-place'), 'Shaft 2');
    expect(ui.getByText('⛔ Keep out: Gas · Shaft 2')).toBeTruthy();
  });

  it('tells someone who is out there, on the talk screen', async () => {
    withDangers([danger({})], [trip]);
    const ui = await render(<FieldPromptCard />);
    expect(ui.getByTestId('field-keep-out').props.children).toBe('⛔ Keep out: Gas · Shaft 2');
    expect(ui.queryByTestId('checkin-ok')).toBeNull();
    await ui.unmount();
    for (const [d, trips] of [
      [danger({}), []],
      [danger({ level: 'care' }), [trip]],
      [danger({ place: 'Shaft 20' }), [trip]],
    ] as [Danger, Trip[]][]) {
      withDangers([d], trips);
      const none = await render(<FieldPromptCard />);
      expect(none.queryByTestId('field-prompt')).toBeNull();
      await none.unmount();
    }
  });

  it('a leader makes the shift report, a member does not see it', async () => {
    withDangers([]);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('report-hours-8'));
    await fireEvent.changeText(ui.getByTestId('report-note'), 'Pump 4');
    await fireEvent.press(ui.getByTestId('report-make'));
    expect(mockWatcher.report).toHaveBeenCalledWith(8, 'Pump 4');
    await waitFor(() => expect(ui.getByText('REPORT TEXT')).toBeTruthy());
    mockWatcher.report.mockRejectedValueOnce(new Error('disk'));
    await fireEvent.press(ui.getByTestId('report-make'));
    await waitFor(() => expect(ui.getByText(/could not be read/)).toBeTruthy());
    expect(ui.queryByTestId('report-text')).toBeNull();
    await ui.unmount();
    withDangers([], [], false);
    const member = await render(<GuideScreen />);
    expect(member.queryByTestId('report-card')).toBeNull();
  });
});

describe('job board (ADR-067)', () => {
  const ME = { peerIdHex: 'aa', name: 'Boss', isSelf: true };
  const RAVI = { peerIdHex: 'bb', name: 'Ravi', isSelf: false };
  const job = (over: Partial<Job>): Job => ({
    id: '0000000a',
    ...RAVI,
    what: 'Bring water',
    place: 'Shaft 2',
    urgent: false,
    forPerson: null,
    at: Math.floor(Date.now() / 1000) - 300,
    doers: [],
    cannot: [],
    closed: null,
    ...over,
  });
  const withJobs = (jobs: Job[], leads = true, more: object = {}) => {
    useIdentityStore.setState({ publicState: { status: 'admin' } as never });
    useFieldStore.setState({
      setup: defaultSetup('mine'),
      members: [
        { ...ME, leads },
        { ...RAVI, leads: false },
      ],
      status: { ...EMPTY_FIELD_STATUS, jobs, ...more },
    });
  };

  it('asks for something; only a leader chooses a person', async () => {
    withJobs([]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('job-summary').props.children).toBe('No open jobs');
    await fireEvent.press(ui.getByTestId('job-open'));
    await fireEvent.press(ui.getByTestId('job-send'));
    expect(mockWatcher.askJob).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('job-word-Check the air'));
    await fireEvent.changeText(ui.getByTestId('job-place'), 'Level 3');
    await fireEvent.press(ui.getByTestId('job-now'));
    await fireEvent.press(ui.getByTestId('job-for-bb'));
    await fireEvent.press(ui.getByTestId('job-send'));
    expect(mockWatcher.askJob).toHaveBeenCalledWith('Check the air', 'Level 3', true, 'bb');
    await waitFor(() => expect(ui.queryByTestId('job-send')).toBeNull());
    await ui.unmount();
    withJobs([], false);
    const member = await render(<GuideScreen />);
    await fireEvent.press(member.getByTestId('job-open'));
    expect(member.queryByTestId('job-for-bb')).toBeNull();
  });

  it('takes a job with one tap and closes it with two', async () => {
    withJobs([job({})], false);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('job-state-0000000a').props.children).toBe('Nobody yet');
    expect(ui.queryByTestId('job-done-0000000a')).toBeNull();
    expect(ui.queryByTestId('job-cannot-0000000a')).toBeNull();
    await fireEvent.press(ui.getByTestId('job-take-0000000a'));
    expect(mockWatcher.moveJob).toHaveBeenLastCalledWith('0000000a', 'take');
    await ui.unmount();
    withJobs([job({ doers: [ME] })], false);
    const mine = await render(<GuideScreen />);
    expect(mine.getByTestId('job-state-0000000a').props.children).toBe('You are on it');
    expect(mine.queryByTestId('job-take-0000000a')).toBeNull();
    expect(mine.queryByTestId('job-cancel-0000000a')).toBeNull();
    await fireEvent.press(mine.getByTestId('job-done-0000000a'));
    expect(mockWatcher.moveJob).toHaveBeenCalledTimes(1);
    await fireEvent.press(mine.getByTestId('job-done-0000000a'));
    expect(mockWatcher.moveJob).toHaveBeenLastCalledWith('0000000a', 'done');
  });

  it('lets a leader call it off and others help', async () => {
    withJobs([job({ doers: [RAVI] })]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('job-state-0000000a').props.children).toBe('Ravi is on it');
    expect(ui.getByText('I help')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('job-cancel-0000000a'));
    await fireEvent.press(ui.getByTestId('job-cancel-0000000a'));
    expect(mockWatcher.moveJob).toHaveBeenCalledWith('0000000a', 'cancel');
  });

  it('asks the chosen person on the talk screen, who may say no', async () => {
    withJobs([job({ forPerson: ME })], false);
    const ui = await render(<FieldPromptCard />);
    expect(ui.getByTestId('field-job').props.children).toBe(
      '🛠️ For you: Bring water · Shaft 2 (Ravi)'
    );
    await fireEvent.press(ui.getByTestId('job-cannot-0000000a'));
    expect(mockWatcher.moveJob).toHaveBeenCalledWith('0000000a', 'drop');
    await ui.unmount();
    withJobs([job({ forPerson: ME, cannot: ['aa'] })], false);
    const no = await render(<FieldPromptCard />);
    expect(no.queryByTestId('field-prompt')).toBeNull();
    await no.unmount();
    const guide = await render(<GuideScreen />);
    expect(guide.getByTestId('job-state-0000000a').props.children).toBe(
      'Nobody yet, you cannot do it'
    );
    expect(guide.getByText('I can do it now')).toBeTruthy();
  });

  it('stays quiet for normal jobs, off duty, and behind a roll call', async () => {
    const urgent = job({ urgent: true });
    const roll = { id: '0000000b', out: null, startedBy: 'Ravi', startedAt: 1, answers: new Map() };
    const off = new Map([['aa', { state: 'off', at: 1 }]]);
    for (const [j, more, text] of [
      [urgent, {}, true],
      [job({}), {}, false],
      [urgent, { lastCheckIn: off }, false],
      [urgent, { roll }, false],
    ] as [Job, object, boolean][]) {
      withJobs([j], false, more);
      const ui = await render(<FieldPromptCard />);
      expect(ui.queryByTestId('field-job') !== null).toBe(text);
      expect(ui.queryByTestId('job-cannot-0000000a')).toBeNull();
      await ui.unmount();
    }
  });
});

describe('supplies board (ADR-074)', () => {
  const at = Math.floor(Date.now() / 1000) - 300;
  const supply = (over: Partial<Supply>): Supply => ({
    id: '0000000a',
    what: 'Water',
    place: 'Gate',
    amount: '5 l',
    level: 'low',
    name: 'Ravi',
    isSelf: false,
    at,
    order: at,
    ...over,
  });
  const withSupplies = (supplies: Supply[], more: object = {}) => {
    useIdentityStore.setState({ publicState: { status: 'member' } as never });
    useFieldStore.setState({
      setup: defaultSetup('mine'),
      members: [{ peerIdHex: 'aa', name: 'Kumar', isSelf: true, leads: false }],
      status: { ...EMPTY_FIELD_STATUS, supplies, ...more },
    });
  };

  it('writes something down', async () => {
    withSupplies([]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('supply-summary').props.children).toBe('Nothing written down yet');
    await fireEvent.press(ui.getByTestId('supply-open'));
    await fireEvent.press(ui.getByTestId('supply-send'));
    expect(mockWatcher.saveSupply).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('supply-word-Water'));
    await fireEvent.changeText(ui.getByTestId('supply-place'), 'Gate');
    await fireEvent.changeText(ui.getByTestId('supply-amount'), '20 l');
    await fireEvent.press(ui.getByTestId('supply-level-low'));
    expect(ui.queryByTestId('supply-remove')).toBeNull();
    await fireEvent.press(ui.getByTestId('supply-send'));
    expect(mockWatcher.saveSupply).toHaveBeenCalledWith(null, {
      what: 'Water',
      place: 'Gate',
      amount: '20 l',
      level: 'low',
    });
    await waitFor(() => expect(ui.queryByTestId('supply-send')).toBeNull());
  });

  it('changes an item, and takes it off with two taps', async () => {
    withSupplies([supply({})]);
    const ui = await render(<GuideScreen />);
    expect(ui.getByText('Gate · Ravi, 5 min ago')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('supply-edit-0000000a'));
    expect(ui.getByTestId('supply-amount').props.value).toBe('5 l');
    await fireEvent.press(ui.getByTestId('supply-level-out'));
    expect(ui.queryByTestId('supply-amount')).toBeNull();
    await fireEvent.press(ui.getByTestId('supply-send'));
    expect(mockWatcher.saveSupply).toHaveBeenCalledWith(
      '0000000a',
      expect.objectContaining({ what: 'Water', level: 'out' })
    );
    await waitFor(() => expect(ui.queryByTestId('supply-send')).toBeNull());
    await fireEvent.press(ui.getByTestId('supply-edit-0000000a'));
    await fireEvent.press(ui.getByTestId('supply-remove'));
    expect(mockWatcher.removeSupply).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('supply-remove'));
    expect(mockWatcher.removeSupply).toHaveBeenCalledWith('0000000a');
  });

  it('opens the form below its item, and at the end when somebody took that off', async () => {
    const items = [supply({}), supply({ id: '0000000b', what: 'Rope' })];
    withSupplies(items);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('supply-edit-0000000a'));
    const row = ui.getByTestId('supply-row-0000000a');
    expect(within(row).getByTestId('supply-amount').props.value).toBe('5 l');
    expect(ui.queryByTestId('supply-open')).toBeNull();
    await act(async () => withSupplies(items.slice(1)));
    expect(ui.getByTestId('supply-amount').props.value).toBe('5 l');
    expect(ui.queryByTestId('supply-row-0000000a')).toBeNull();
  });

  it('asks for more only once, and not while there is enough', async () => {
    const asked: Job = {
      id: '0000000d',
      peerIdHex: 'bb',
      name: 'Ravi',
      isSelf: false,
      what: 'Bring more: Fuel',
      place: 'Gate',
      urgent: true,
      forPerson: null,
      at,
      doers: [],
      cannot: [],
      closed: null,
    };
    withSupplies(
      [
        supply({ id: '0000000b', what: 'Fuel', level: 'out' }),
        supply({}),
        supply({ id: '0000000c', what: 'Rope', level: 'ok' }),
      ],
      { jobs: [asked] }
    );
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('supply-summary').props.children).toBe('3 items · 1 empty · 1 low');
    expect(ui.getByTestId('supply-job-0000000b').props.children).toBe('Asked for more. Nobody yet');
    expect(ui.queryByTestId('supply-ask-0000000b')).toBeNull();
    expect(ui.queryByTestId('supply-ask-0000000c')).toBeNull();
    await fireEvent.press(ui.getByTestId('supply-ask-0000000a'));
    expect(mockWatcher.askForSupply).toHaveBeenCalledWith('0000000a');
  });

  it('keeps a long list short until asked', async () => {
    withSupplies(
      Array.from({ length: 9 }, (_, n) => supply({ id: `0000000${n}`, what: `Item ${n}` }))
    );
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('supply-row-00000008')).toBeNull();
    await fireEvent.press(ui.getByTestId('supply-all'));
    expect(ui.getByTestId('supply-row-00000008')).toBeTruthy();
  });
});

describe('tools (ADR-063)', () => {
  const open = async () => {
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('guide-tab-tools'));
    return ui;
  };

  it('works out heat and cold from the buttons', async () => {
    const ui = await open();
    expect(ui.getByText('Feels like 37 °C (99 °F)')).toBeTruthy();
    await fireEvent.press(ui.getByTestId('heat-temp-plus-5'));
    expect(ui.getByText(/Danger: heatstroke/)).toBeTruthy();
    for (let i = 0; i < 4; i += 1) await fireEvent.press(ui.getByTestId('cold-temp-minus-5'));
    await fireEvent.press(ui.getByTestId('cold-wind-70'));
    expect(ui.getByText(/Skin freezes in/)).toBeTruthy();
    await fireEvent.press(ui.getByTestId('cold-wind-0'));
    expect(ui.getByText('Feels like -30 °C (-22 °F)')).toBeTruthy();
  });

  it('measures lightning, and keeps the wait when the tab changes', async () => {
    const ui = await open();
    await fireEvent.press(ui.getByTestId('storm-flash'));
    useStormStore.setState({ flashMs: Date.now() - 9000 });
    await fireEvent.press(ui.getByTestId('storm-thunder'));
    expect(ui.getByText('Lightning, about 3 km away')).toBeTruthy();
    expect(ui.queryByTestId('storm-share')).toBeNull(); // no team
    await fireEvent.press(ui.getByTestId('guide-tab-today'));
    await fireEvent.press(ui.getByTestId('guide-tab-tools'));
    expect(ui.getByText(/Go into a solid building/)).toBeTruthy();
    await fireEvent.press(ui.getByTestId('storm-reset'));
    expect(ui.queryByTestId('storm-result')).toBeNull();
    // Thunder without a flash still starts the wait.
    await fireEvent.press(ui.getByTestId('storm-thunder'));
    expect(ui.getByTestId('storm-result')).toBeTruthy();
  });

  it('needs a position for the daylight', async () => {
    const ui = await open();
    expect(ui.getByTestId('daylight-none')).toBeTruthy();
    await ui.unmount();
    useMapStore.setState({ own: { lat: 7, lon: 80, accuracyM: 5, atMs: 0 } as never });
    const located = await open();
    expect(located.getByTestId('daylight-result')).toBeTruthy();
  });
});

describe('casualty card (ADR-070)', () => {
  const now = Math.floor(Date.now() / 1000);
  const ME = 'bb'.repeat(32);
  const card = (o: Partial<Casualty> = {}): Casualty => ({
    id: 'h1',
    peerIdHex: 'cc'.repeat(32),
    name: 'Kumar',
    isSelf: false,
    what: 'Fell',
    place: 'Block B',
    who: 'Man, about 40',
    injuries: 'Left leg',
    hurtAt: now - 600,
    checks: [{ awake: 'A', breathing: 'ok', seen: '', did: '', by: 'Kumar', at: now - 300 }],
    helpers: ['cc'.repeat(32)],
    closed: null,
    ...o,
  });
  const team = (hurt: Casualty[], leads = false) => {
    useIdentityStore.setState({ publicState: { status: 'member' } as never });
    useFieldStore.setState({
      loaded: true,
      status: { ...EMPTY_FIELD_STATUS, hurt },
      members: [{ peerIdHex: ME, name: 'Me', isSelf: true, leads }],
    });
  };

  it('writes a card under First aid', async () => {
    team([]);
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('hurt-card')).toBeNull();
    await fireEvent.press(ui.getByTestId('guide-tab-aid'));
    await fireEvent.press(ui.getByTestId('hurt-open'));
    await fireEvent.press(ui.getByTestId('hurt-send'));
    expect(mockWatcher.reportHurt).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('hurt-word-Fell'));
    await fireEvent.press(ui.getByTestId('hurt-when-15'));
    await fireEvent.press(ui.getByTestId('hurt-awake-V'));
    await fireEvent.press(ui.getByTestId('hurt-breathing-bad'));
    await fireEvent.press(ui.getByTestId('hurt-breathing-bad'));
    await fireEvent.changeText(ui.getByTestId('hurt-place'), 'Block B');
    await fireEvent.press(ui.getByTestId('hurt-send'));
    expect(mockWatcher.reportHurt).toHaveBeenCalledWith(
      { what: 'Fell', place: 'Block B', who: '', injuries: '', minutesAgo: 15 },
      { awake: 'V', breathing: null, seen: '', did: '' }
    );
    await waitFor(() => expect(ui.queryByTestId('hurt-send')).toBeNull());
  });

  it('anyone adds a check and reads the handover; closing is for helpers and leaders', async () => {
    team([card()]);
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('hurt-handed-h1')).toBeNull();
    await fireEvent.press(ui.getByTestId('hurt-handover-h1'));
    expect(ui.getByTestId('hurt-handover-text')).toHaveTextContent(/Injuries: Left leg/);
    await fireEvent.press(ui.getByTestId('hurt-check-h1'));
    await fireEvent.changeText(ui.getByTestId('hurt-did'), 'Splint');
    await fireEvent.press(ui.getByTestId('hurt-send'));
    expect(mockWatcher.checkHurt).toHaveBeenCalledWith('h1', {
      awake: null,
      breathing: null,
      seen: '',
      did: 'Splint',
    });
  });

  it('is closed with two taps by someone who helped', async () => {
    team([card({ helpers: ['cc'.repeat(32), ME] })]);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('hurt-handed-h1'));
    expect(mockWatcher.closeHurt).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('hurt-handed-h1'));
    expect(mockWatcher.closeHurt).toHaveBeenCalledWith('h1', 'handed');
  });

  it('names the first aid card, and tells everyone on the talk screen when it is serious', async () => {
    team([card()]);
    const quiet = await render(<FieldPromptCard />);
    expect(quiet.queryByTestId('field-hurt')).toBeNull();
    await quiet.unmount();
    const bad = { awake: 'U', breathing: 'none', seen: '', did: '', by: 'Kumar', at: now } as const;
    team([card({ checks: [bad] })]);
    const talk = await render(<FieldPromptCard />);
    expect(talk.getByTestId('field-hurt')).toHaveTextContent('🩹 Badly hurt: Fell · Block B');
    await talk.unmount();
    const ui = await render(<GuideScreen />);
    expect(ui.getByTestId('hurt-aid-h1')).toHaveTextContent(/Not breathing: CPR/);
  });
});

describe('everybody out (ADR-071)', () => {
  const now = Math.floor(Date.now() / 1000);
  const ME = 'bb'.repeat(32);
  const OTHER = 'cc'.repeat(32);
  const roll = (answered: string[] = []): RollCall => ({
    id: 'e1',
    out: { why: 'Gas', meet: 'Gate 1', calls: [{ id: 'e1', peer: OTHER }] },
    startedBy: 'Kumar',
    startedAt: now - 60,
    answers: new Map(answered.map((p) => [p, { state: 'ok' as const, at: now }])),
  });
  const team = (r: RollCall | null, leads = false) => {
    useIdentityStore.setState({ publicState: { status: 'member' } as never });
    useFieldStore.setState({
      loaded: true,
      status: { ...EMPTY_FIELD_STATUS, roll: r },
      members: [
        { peerIdHex: ME, name: 'Me', isSelf: true, leads },
        { peerIdHex: OTHER, name: 'Kumar', isSelf: false, leads: false },
      ],
    });
  };

  it('needs a hold, not a tap', async () => {
    team(null);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('evacuate-open'));
    await fireEvent.press(ui.getByTestId('evacuate-word-Fire'));
    await fireEvent.changeText(ui.getByTestId('evacuate-meet'), 'Gate 1');
    await fireEvent.press(ui.getByTestId('evacuate-hold'));
    expect(mockWatcher.startEvacuation).not.toHaveBeenCalled();
    await fireEvent(ui.getByTestId('evacuate-hold'), 'longPress');
    expect(mockWatcher.startEvacuation).toHaveBeenCalledWith('Fire', 'Gate 1');
  });

  it('keeps the hold button until the finger lifts, then closes the form', async () => {
    // Taking it away earlier swallows the next tap (seen on a Galaxy A21s).
    team(null);
    const ui = await render(<GuideScreen />);
    await fireEvent.press(ui.getByTestId('evacuate-open'));
    await fireEvent(ui.getByTestId('evacuate-hold'), 'pressIn');
    await fireEvent(ui.getByTestId('evacuate-hold'), 'longPress');
    await act(async () => team(roll()));
    expect(ui.getByTestId('evacuate-hold')).toHaveTextContent('Let go');
    await fireEvent(ui.getByTestId('evacuate-hold'), 'pressOut');
    expect(ui.queryByTestId('evacuate-card')).toBeNull();
    await act(async () => team(null));
    expect(ui.queryByTestId('evacuate-hold')).toBeNull();
    expect(ui.getByTestId('evacuate-open')).toBeTruthy();
  });

  it('covers the app until the person answers, or stops the sound', async () => {
    team(roll());
    const ui = await render(<EvacuationAlert />);
    expect(ui.getByTestId('evacuation-alert')).toHaveTextContent(/Gas.*Go to: Gate 1/);
    await fireEvent.press(ui.getByTestId('checkin-ok'));
    expect(mockWatcher.checkIn).toHaveBeenCalledWith('ok');
    await fireEvent.press(ui.getByTestId('evacuation-hide'));
    expect(mockWatcher.silence).toHaveBeenCalled();
    expect(ui.queryByTestId('evacuation-alert')).toBeNull();
    // The question is still on the talk screen.
    const talk = await render(<FieldPromptCard />);
    expect(talk.getByTestId('field-out')).toHaveTextContent(/Everybody out: Gas · go to Gate 1/);
    expect(talk.getByTestId('checkin-ok')).toHaveTextContent("I'm out");
  });

  it('is gone after the answer; the talk screen still counts', async () => {
    team(roll([ME]));
    const ui = await render(<EvacuationAlert />);
    expect(ui.queryByTestId('evacuation-alert')).toBeNull();
    const talk = await render(<FieldPromptCard />);
    expect(talk.getByTestId('field-out-count')).toHaveTextContent(
      '1 of 2 out · Not out yet: Kumar'
    );
    expect(talk.queryByTestId('checkin-ok')).toBeNull();
  });

  it('is ended by a leader with two taps, not by others', async () => {
    team(roll([ME]));
    const member = await render(<GuideScreen />);
    expect(member.queryByTestId('evacuation-end')).toBeNull();
    expect(member.queryByTestId('evacuate-card')).toBeNull();
    await member.unmount();
    team(roll([ME]), true);
    const ui = await render(<GuideScreen />);
    expect(ui.queryByTestId('headcount-roll')).toBeNull();
    await fireEvent.press(ui.getByTestId('evacuation-end'));
    expect(mockWatcher.endEvacuation).not.toHaveBeenCalled();
    await fireEvent.press(ui.getByTestId('evacuation-end'));
    expect(mockWatcher.endEvacuation).toHaveBeenCalled();
  });
});
