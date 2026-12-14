import { create } from 'zustand';

import { getVoiceOptions, setVoiceOptions, type VoiceOptions } from '../services/engine';

type VoiceSwitch = 'noiseSuppression' | 'silenceTrim' | 'vox';

interface VoiceStore {
  options: VoiceOptions;
  error: string | null;
  /** Re-reads the native switches (also picks up mlAvailable once the engine has started). */
  refresh: () => void;
  toggle: (key: VoiceSwitch, value: boolean) => Promise<void>;
}

/** Voice processing switches (ADR-047), stored natively; shared by Settings and the Talk panel. */
export const useVoiceStore = create<VoiceStore>((set, get) => ({
  options: getVoiceOptions(),
  error: null,
  refresh: () => set({ options: getVoiceOptions() }),
  toggle: async (key, value) => {
    const previous = get().options;
    set({ options: { ...previous, [key]: value }, error: null });
    const saved = await setVoiceOptions({ [key]: value });
    if (saved === null) {
      set({ options: previous, error: 'Could not save. Try again.' });
    } else {
      set({ options: saved });
    }
  },
}));
