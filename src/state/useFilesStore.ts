import { create } from 'zustand';

import type { FileStatus } from '../services/fileTransfer';

/** File transfer state for the UI (ADR-044), keyed by content hash. */
export interface FilesStoreState {
  statuses: Record<string, FileStatus>;
  /** file:// URIs of complete files. */
  uris: Record<string, string>;
  /** Hash being sent from this phone (picking / importing), if any. */
  preparing: boolean;
  lastError: string | null;
  setStatus: (hash: string, status: FileStatus) => void;
  setUri: (hash: string, uri: string) => void;
  setPreparing: (preparing: boolean, error?: string | null) => void;
}

export const useFilesStore = create<FilesStoreState>((set) => ({
  statuses: {},
  uris: {},
  preparing: false,
  lastError: null,
  setStatus: (hash, status) => set((s) => ({ statuses: { ...s.statuses, [hash]: status } })),
  setUri: (hash, uri) => set((s) => ({ uris: { ...s.uris, [hash]: uri } })),
  setPreparing: (preparing, error = null) => set({ preparing, lastError: error }),
}));
