import { create } from 'zustand';

import type { EngineEventPayload } from '../services/engine';

interface EngineState {
  lastPingResult: string | null;
  lastEvent: EngineEventPayload | null;
  lastError: string | null;
  setPingResult: (result: string) => void;
  setLastEvent: (event: EngineEventPayload) => void;
  setLastError: (error: string | null) => void;
  reset: () => void;
}

export const useEngineStore = create<EngineState>((set) => ({
  lastPingResult: null,
  lastEvent: null,
  lastError: null,
  setPingResult: (result) => set({ lastPingResult: result, lastError: null }),
  setLastEvent: (event) => set({ lastEvent: event }),
  setLastError: (error) => set({ lastError: error }),
  reset: () => set({ lastPingResult: null, lastEvent: null, lastError: null }),
}));
