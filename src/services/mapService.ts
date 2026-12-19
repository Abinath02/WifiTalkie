/**
 * Offline map wiring (ADR-046): team positions, own location, downloaded areas and imported
 * map files. UI-facing; the pure parts live in core/geo and services/geoShare.
 */
import {
  LocationManager,
  OfflineManager,
  type GeolocationPosition,
  type OfflinePack,
  type OfflinePackStatus,
} from '@maplibre/maplibre-react-native';
import { AppState, PermissionsAndroid, Platform, type Permission } from 'react-native';

import {
  DOWNLOAD_BYTE_LIMIT,
  DOWNLOAD_MAX_ZOOM,
  DOWNLOAD_TILE_LIMIT,
  ONLINE_STYLE_URL,
  chooseMaxZoom,
  tileCount,
  type LatLonBounds,
} from '../core/geo';
import { createLogger } from '../core/logger';
import { useMapStore, type MapArea } from '../state/useMapStore';
import { nativeMap } from './engine';
import { GeoShareService } from './geoShare';
import { linkService } from './link';

const log = createLogger('services/map');

export const geoShareService = new GeoShareService({ link: linkService });

/** Smallest zoom kept in a download: enough to find the area from the region view. */
export const DOWNLOAD_MIN_ZOOM = 8;
/** Fewest zoom levels a download must reach to be useful (street level). */
export const DOWNLOAD_MIN_USEFUL_ZOOM = 13;

let locationOn = false;

export const LOCATION_OFF_MESSAGE =
  'Location is off in phone settings. Turn it on to share your position.';

/** The phone's Location setting (Android only answers this; others assume on). */
export function locationServicesOn(): boolean {
  return nativeMap.isLocationEnabled();
}

function onFix(p: GeolocationPosition): void {
  const c = p.coords;
  if (!Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
  const own = {
    lat: c.latitude,
    lon: c.longitude,
    accuracyM: Number.isFinite(c.accuracy) ? c.accuracy : 0,
    atSec: Math.floor((p.timestamp > 0 ? p.timestamp : Date.now()) / 1000),
  };
  useMapStore.getState().setOwn(own);
  geoShareService.updateOwn(own);
}

function startLocation(): void {
  if (locationOn) return;
  locationOn = true;
  LocationManager.setMinDisplacement(5);
  LocationManager.addListener(onFix);
  LocationManager.start();
}

function stopLocation(): void {
  if (!locationOn) return;
  locationOn = false;
  LocationManager.removeListener(onFix);
  LocationManager.stop();
  useMapStore.getState().setOwn(null);
}

/** Asks for location; precise or approximate both count. */
async function askLocationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return LocationManager.requestPermissions();
  const fine = PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION as Permission;
  const coarse = PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION as Permission;
  const res = await PermissionsAndroid.requestMultiple([fine, coarse]);
  const ok = PermissionsAndroid.RESULTS.GRANTED;
  return res[fine] === ok || res[coarse] === ok;
}

async function hasLocationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    // iOS answers without a question once the user has decided, and sharing was switched on only
    // after that. With Location Services off it cannot tell; that is not a refusal.
    return !nativeMap.isLocationEnabled() || (await LocationManager.requestPermissions());
  }
  const fine = PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION as Permission;
  const coarse = PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION as Permission;
  return (await PermissionsAndroid.check(fine)) || (await PermissionsAndroid.check(coarse));
}

/** Turns location sharing on (asks for permission) or off. Resolves to the new state. */
export async function setShareLocation(on: boolean): Promise<boolean> {
  const store = useMapStore.getState();
  if (on) {
    let granted = false;
    try {
      granted = await askLocationPermission();
    } catch {
      granted = false;
    }
    if (!granted) {
      store.setBusy(null, 'Location permission is needed to share your position.');
      return false;
    }
  }
  nativeMap.setPrefs({ shareLocation: on });
  store.setPrefs({ shareLocation: on });
  geoShareService.setSharing(on);
  if (on) startLocation();
  else stopLocation();
  if (on && !nativeMap.isLocationEnabled()) store.setBusy(null, LOCATION_OFF_MESSAGE);
  return on;
}

export function setBaseMap(baseMap: string): void {
  nativeMap.setPrefs({ baseMap });
  useMapStore.getState().setPrefs({ baseMap });
}

function areaFromPack(pack: OfflinePack, status: OfflinePackStatus | null): MapArea {
  const name = typeof pack.metadata?.name === 'string' ? pack.metadata.name : 'Area';
  return {
    id: pack.id,
    name,
    percentage: status ? Math.max(0, Math.min(100, status.percentage)) : 0,
    state: status?.state ?? 'inactive',
    bytes: status?.completedResourceSize ?? 0,
  };
}

const onProgress = (pack: OfflinePack, status: OfflinePackStatus): void => {
  const area = areaFromPack(pack, status);
  useMapStore.getState().upsertArea(area);
  // Keep each download inside OpenFreeMap's 50 MB limit.
  if (status.state === 'active' && status.completedResourceSize > DOWNLOAD_BYTE_LIMIT) {
    log.warn('area download over byte limit, paused', { id: pack.id.slice(0, 8) });
    void pack.pause();
    useMapStore.getState().upsertArea({ ...area, state: 'inactive' });
    useMapStore.getState().setBusy(null, 'Download stopped at 50 MB. Pick a smaller area.');
  }
};

const onPackError = (_pack: OfflinePack, err: { message: string }): void => {
  log.warn('area download error', { message: err.message.slice(0, 80) });
  useMapStore.getState().setBusy(null, 'Download failed. Check the internet and try again.');
};

export async function refreshAreas(): Promise<void> {
  try {
    const packs = await OfflineManager.getPacks();
    const areas = await Promise.all(
      packs.map(async (p) => areaFromPack(p, await p.status().catch(() => null)))
    );
    useMapStore.getState().setAreas(areas);
  } catch {
    log.warn('could not list offline areas');
  }
}

export type DownloadPlan =
  { ok: true; maxZoom: number; tiles: number } | { ok: false; reason: 'too_big' };

/** What a download of `bounds` would fetch, within OpenFreeMap's per-download tile limit. */
export function planDownload(bounds: LatLonBounds): DownloadPlan {
  const maxZoom = chooseMaxZoom(bounds, DOWNLOAD_MIN_ZOOM, DOWNLOAD_MAX_ZOOM, DOWNLOAD_TILE_LIMIT);
  if (maxZoom === null || maxZoom < DOWNLOAD_MIN_USEFUL_ZOOM)
    return { ok: false, reason: 'too_big' };
  return { ok: true, maxZoom, tiles: tileCount(bounds, DOWNLOAD_MIN_ZOOM, maxZoom) };
}

export async function downloadArea(bounds: LatLonBounds, name: string): Promise<boolean> {
  const plan = planDownload(bounds);
  const store = useMapStore.getState();
  if (!plan.ok) {
    store.setBusy(null, 'Area too big. Zoom in and try again.');
    return false;
  }
  store.setBusy('download');
  try {
    OfflineManager.setTileCountLimit(DOWNLOAD_TILE_LIMIT);
    const pack = await OfflineManager.createPack(
      {
        mapStyle: ONLINE_STYLE_URL,
        bounds: [bounds.west, bounds.south, bounds.east, bounds.north],
        minZoom: DOWNLOAD_MIN_ZOOM,
        maxZoom: plan.maxZoom,
        metadata: { name },
      },
      onProgress,
      onPackError
    );
    store.upsertArea(areaFromPack(pack, null));
    store.setBusy(null);
    return true;
  } catch {
    log.warn('could not start area download');
    store.setBusy(null, 'Could not start the download.');
    return false;
  }
}

export async function deleteArea(id: string): Promise<void> {
  try {
    await OfflineManager.deletePack(id);
  } catch {
    log.warn('could not delete area');
  }
  await refreshAreas();
}

export async function refreshMapFiles(): Promise<void> {
  useMapStore.getState().setFiles(await nativeMap.listFiles());
}

export async function importMapFile(uri: string): Promise<boolean> {
  const store = useMapStore.getState();
  store.setBusy('import');
  const res = await nativeMap.importFile(uri);
  if (!res.ok) {
    const msg =
      res.reason === 'UNSUPPORTED'
        ? 'Not a map file. Use .mbtiles or .pmtiles (vector or raster).'
        : res.reason === 'TOO_LARGE'
          ? 'Map file is larger than 2 GB.'
          : 'Could not import that file.';
    store.setBusy(null, msg);
    return false;
  }
  await refreshMapFiles();
  setBaseMap(res.file.id);
  store.setBusy(null);
  return true;
}

export async function deleteMapFile(id: string): Promise<void> {
  await nativeMap.deleteFile(id);
  if (useMapStore.getState().baseMap === id) setBaseMap('online');
  await refreshMapFiles();
}

let started = false;

const PERMISSION_RECHECK_MS = 10_000;

function stopSharingNoPermission(tell: boolean): void {
  nativeMap.setPrefs({ shareLocation: false });
  const store = useMapStore.getState();
  store.setPrefs({ shareLocation: false });
  geoShareService.setSharing(false);
  stopLocation();
  if (tell) store.setBusy(null, 'Location permission was removed, so sharing is off.');
}

/** Location setting seen at the last check (null until sharing starts). */
let lastLocationEnabled: boolean | null = null;

async function recheckPermission(): Promise<void> {
  if (!useMapStore.getState().shareLocation) {
    lastLocationEnabled = null;
    return;
  }
  // MapLibre picks its location providers when it starts: started with Location off, it only
  // listens passively. Restart it when the phone's Location setting comes back on.
  const enabled = nativeMap.isLocationEnabled();
  if (enabled && lastLocationEnabled === false && locationOn) {
    log.info('location setting turned on, restarting location');
    stopLocation();
    startLocation();
  }
  lastLocationEnabled = enabled;
  let ok = false;
  try {
    ok = await hasLocationPermission();
  } catch {
    ok = false;
  }
  if (!ok && useMapStore.getState().shareLocation) {
    log.info('location permission gone, sharing off');
    stopSharingNoPermission(true);
  }
}

/** Starts position sharing and loads map state; runs with the other link services. */
export function startMapServices(): () => void {
  if (started) return () => undefined;
  started = true;
  nativeMap.init();
  const prefs = nativeMap.getPrefs();
  useMapStore.getState().setPrefs(prefs);
  geoShareService.start();
  const unsub = geoShareService.subscribe((team) => useMapStore.getState().setTeam(team));
  void refreshMapFiles();
  void refreshAreas();
  if (prefs.shareLocation) {
    // Resume sharing only if the permission is still there; never ask on start.
    void hasLocationPermission().then((ok) => {
      if (ok) {
        geoShareService.setSharing(true);
        startLocation();
      } else {
        stopSharingNoPermission(false);
      }
    });
  }
  // A one-time or revoked permission ends sharing without telling the app: re-check when the
  // app comes back and while sharing, so the switch never shows "on" while nothing is sent.
  const appState = AppState.addEventListener('change', (s) => {
    if (s === 'active') void recheckPermission();
  });
  const recheck = setInterval(() => void recheckPermission(), PERMISSION_RECHECK_MS);
  return () => {
    appState.remove();
    clearInterval(recheck);
    unsub();
    geoShareService.stop();
    stopLocation();
    started = false;
  };
}
