import { defaultSetup } from '../../core/fields';
import { SETUP_KEY, SETUP_SEEN_KEY, useFieldStore } from '../useFieldStore';

const mockPrefs = new Map<string, string>();
jest.mock('../../services/prefs', () => ({
  prefsStore: {
    get: async (key: string) => mockPrefs.get(key) ?? null,
    set: async (key: string, value: string | null) => {
      if (value === null) mockPrefs.delete(key);
      else mockPrefs.set(key, value);
      return true;
    },
  },
}));
const mockManDown = jest.fn(async () => ({ ok: true }));
jest.mock('../../services/engine', () => ({
  setManDownEnabled: () => mockManDown(),
  setPowerSaver: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../useVoiceStore', () => ({
  useVoiceStore: { getState: () => ({ toggle: async () => undefined, error: null }) },
}));

const store = () => useFieldStore.getState();

describe('the field of a login', () => {
  beforeEach(async () => {
    mockPrefs.clear();
    mockManDown.mockClear();
    useFieldStore.setState({ setup: null, suggested: null, asking: false, firstRun: false });
  });

  it('asks again after an earlier skip, starting with the field of the account', async () => {
    mockPrefs.set(SETUP_SEEN_KEY, '1');
    await store().load();
    expect(store().asking).toBe(false);
    store().suggest('polar');
    expect(store()).toMatchObject({ asking: true, suggested: 'polar' });
  });

  it('uses the field also when the questions are skipped, without touching a switch', () => {
    store().suggest('polar');
    store().skip();
    expect(store()).toMatchObject({ asking: false, suggested: null, setup: defaultSetup('polar') });
    expect(JSON.parse(mockPrefs.get(SETUP_KEY) ?? '')).toEqual(defaultSetup('polar'));
    expect(mockManDown).not.toHaveBeenCalled();
  });

  it('keeps answers for the same field, and own answers when closed', () => {
    const mine = defaultSetup('mine');
    useFieldStore.setState({ setup: mine });
    store().suggest('mine');
    store().suggest(null);
    expect(store().asking).toBe(false);
    store().suggest('polar');
    store().skip();
    expect(store().setup).toEqual(mine);
  });
});
