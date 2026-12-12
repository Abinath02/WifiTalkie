import { create } from 'zustand';

import type { SosAlert, SosReason } from '../core/sos';

/** SOS state for the UI (ADR-042). Public data only: names, reasons, times. */
export interface SosStoreState {
  /** Active SOS from other members, newest first. */
  alerts: SosAlert[];
  /** This phone's own active SOS, if any. */
  own: SosAlert | null;
  /** Man-down countdown running on this phone. */
  prealarm: { reason: SosReason; deadlineMs: number } | null;
  /** Sending an SOS or cancel right now. */
  sending: boolean;
  lastError: string | null;
  setActive: (alerts: SosAlert[]) => void;
  setPrealarm: (p: { reason: SosReason; deadlineMs: number } | null) => void;
  setSending: (sending: boolean, error?: string | null) => void;
}

export const useSosStore = create<SosStoreState>((set) => ({
  alerts: [],
  own: null,
  prealarm: null,
  sending: false,
  lastError: null,
  setActive: (all) =>
    set({ alerts: all.filter((a) => !a.isSelf), own: all.find((a) => a.isSelf) ?? null }),
  setPrealarm: (prealarm) => set({ prealarm }),
  setSending: (sending, error = null) => set({ sending, lastError: error }),
}));
