import { create } from 'zustand';

import type { GeoPosition } from '../core/geo';
import type { EngineMapFile } from '../services/engine';
import type { TeamPosition } from '../services/geoShare';

/** One offline area downloaded from the online map (a MapLibre offline pack). */
export interface MapArea {
  id: string;
  name: string;
  /** 0..100 */
  percentage: number;
  state: 'inactive' | 'active' | 'complete';
  bytes: number;
}

/** Map state for the UI (ADR-046). Positions live in memory only. */
export interface MapStoreState {
  shareLocation: boolean;
  /** 'online' or an imported file id. */
  baseMap: string;
  own: GeoPosition | null;
  team: TeamPosition[];
  files: EngineMapFile[];
  areas: MapArea[];
  busy: string | null;
  lastError: string | null;
  setPrefs: (p: { shareLocation?: boolean; baseMap?: string }) => void;
  setOwn: (p: GeoPosition | null) => void;
  setTeam: (team: TeamPosition[]) => void;
  setFiles: (files: EngineMapFile[]) => void;
  setAreas: (areas: MapArea[]) => void;
  upsertArea: (area: MapArea) => void;
  setBusy: (busy: string | null, error?: string | null) => void;
}

export const useMapStore = create<MapStoreState>((set) => ({
  shareLocation: false,
  baseMap: 'online',
  own: null,
  team: [],
  files: [],
  areas: [],
  busy: null,
  lastError: null,
  setPrefs: (p) => set(p),
  setOwn: (own) => set({ own }),
  setTeam: (team) => set({ team }),
  setFiles: (files) => set({ files }),
  setAreas: (areas) => set({ areas }),
  upsertArea: (area) =>
    set((s) => {
      const i = s.areas.findIndex((a) => a.id === area.id);
      if (i < 0) return { areas: [area, ...s.areas] };
      const areas = s.areas.slice();
      areas[i] = area;
      return { areas };
    }),
  setBusy: (busy, error = null) => set({ busy, lastError: error }),
}));
