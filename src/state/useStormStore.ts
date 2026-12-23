import { create } from 'zustand';

/** Lightning timer (ADR-063). In memory, so changing the tab does not stop it. */
export interface StormState {
  /** A flash whose thunder has not been heard yet. */
  flashMs: number | null;
  lastThunderMs: number | null;
  /** Seconds between the last flash and its thunder. */
  seconds: number | null;
  flash: (nowMs: number) => void;
  /** Without a flash it only starts the waiting time again. */
  thunder: (nowMs: number) => void;
  /** No thunder came for the flash. */
  dropFlash: () => void;
  clear: () => void;
}

export const useStormStore = create<StormState>((set, get) => ({
  flashMs: null,
  lastThunderMs: null,
  seconds: null,
  flash: (nowMs) => set({ flashMs: nowMs }),
  thunder: (nowMs) => {
    const { flashMs } = get();
    set({
      flashMs: null,
      lastThunderMs: nowMs,
      seconds: flashMs === null ? null : Math.max(0, (nowMs - flashMs) / 1000),
    });
  },
  dropFlash: () => set({ flashMs: null }),
  clear: () => set({ flashMs: null, lastThunderMs: null, seconds: null }),
}));
