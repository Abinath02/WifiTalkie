import { create } from 'zustand';

import {
  EMPTY_FIELD_STATUS,
  checklistToday,
  defaultSetup,
  fieldProfile,
  localDay,
  parseChecklist,
  parseSetup,
  switchesFor,
  type ChecklistState,
  type FieldId,
  type FieldMember,
  type FieldProfile,
  type FieldSetup,
  type FieldStatus,
} from '../core/fields';
import { setManDownEnabled, setPowerSaver } from '../services/engine';
import { prefsStore } from '../services/prefs';

import { useVoiceStore } from './useVoiceStore';

export const SETUP_KEY = 'field_setup_v1';
export const SETUP_SEEN_KEY = 'field_setup_seen_v1';
export const CHECKLIST_KEY = 'field_checklist_v1';

interface FieldStoreState {
  /** False until the stored answers were read. */
  loaded: boolean;
  /** Null when the questions were skipped. */
  setup: FieldSetup | null;
  /** Show the first-time questions. */
  asking: boolean;
  /** The questions of the first start: the app behind them is not shown yet. */
  firstRun: boolean;
  /** Counts finished answers; the settings cards read their switches again. */
  applied: number;
  checklist: ChecklistState | null;
  status: FieldStatus;
  members: FieldMember[];
  /** The field the admin gave this account (ADR-062): the questions start with it. */
  suggested: FieldId | null;

  load: () => Promise<void>;
  /** Saves the answers and sets the app's switches. Resolves the switches that failed. */
  finish: (setup: FieldSetup) => Promise<string[]>;
  skip: () => void;
  askAgain: () => void;
  /** After a login. Asks again when the answers were for another field. */
  suggest: (field: FieldId | null) => void;
  toggleCheck: (id: string) => void;
  clearChecklist: () => void;
  setStatus: (status: FieldStatus, members: FieldMember[]) => void;
}

export const useFieldStore = create<FieldStoreState>((set, get) => ({
  loaded: false,
  setup: null,
  asking: false,
  firstRun: false,
  applied: 0,
  checklist: null,
  status: EMPTY_FIELD_STATUS,
  members: [],
  suggested: null,

  load: async () => {
    try {
      const setup = parseSetup(await prefsStore.get(SETUP_KEY));
      const seen = (await prefsStore.get(SETUP_SEEN_KEY)) !== null;
      const checklist = parseChecklist(await prefsStore.get(CHECKLIST_KEY));
      set({ loaded: true, setup, checklist, asking: !seen, firstRun: !seen });
    } catch {
      // Never keep someone out of the app (and the SOS button) because a setting is unreadable.
      set({ loaded: true, setup: null, asking: false });
    }
  },

  finish: async (setup) => {
    set({ setup, asking: false, firstRun: false, suggested: null });
    const failed: string[] = [];
    if (!(await prefsStore.set(SETUP_KEY, JSON.stringify(setup)))) failed.push('your answers');
    await prefsStore.set(SETUP_SEEN_KEY, '1');
    const sw = switchesFor(setup);
    const voice = useVoiceStore.getState();
    await voice.toggle('noiseSuppression', sw.noiseSuppression);
    if (useVoiceStore.getState().error !== null) failed.push('noise suppression');
    await voice.toggle('vox', sw.vox);
    if (useVoiceStore.getState().error !== null) failed.push('hands-free talk');
    if (!(await setManDownEnabled(sw.manDown)).ok) failed.push('man-down alarm');
    if (!(await setPowerSaver(sw.powerSaver)).ok) failed.push('battery saver');
    set({ applied: get().applied + 1 });
    return failed;
  },

  skip: () => {
    const { setup, suggested } = get();
    if (setup === null && suggested !== null) {
      // The guide still fits the account; the switches stay as they are.
      const usual = defaultSetup(suggested);
      set({ setup: usual });
      void prefsStore.set(SETUP_KEY, JSON.stringify(usual));
    }
    set({ asking: false, firstRun: false, suggested: null });
    void prefsStore.set(SETUP_SEEN_KEY, '1');
  },

  askAgain: () => set({ asking: true }),

  suggest: (field) => {
    if (field === null || get().setup?.fieldId === field) return;
    set({ suggested: field, asking: true });
  },

  toggleCheck: (id) => {
    const fieldId = get().setup?.fieldId ?? 'general';
    const now = checklistToday(get().checklist, fieldId, localDay(Date.now()));
    const done = now.done.includes(id) ? now.done.filter((d) => d !== id) : [...now.done, id];
    const checklist = { ...now, done };
    set({ checklist });
    void prefsStore.set(CHECKLIST_KEY, JSON.stringify(checklist));
  },

  clearChecklist: () => {
    set({ checklist: null });
    void prefsStore.set(CHECKLIST_KEY, null);
  },

  setStatus: (status, members) => set({ status, members }),
}));

/** The chosen field, "Other team" when the questions were skipped. */
export function useFieldProfile(): FieldProfile {
  return fieldProfile(useFieldStore((s) => s.setup?.fieldId) ?? 'general');
}
