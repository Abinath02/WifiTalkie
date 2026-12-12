/**
 * Map styles (ADR-046). The online base map is OpenFreeMap "liberty"; areas downloaded from it
 * are served from MapLibre's offline database under the same style URL.
 *
 * An imported .mbtiles / .pmtiles file gets a style built here:
 * - raster tiles (png/jpg/webp): one raster layer;
 * - vector tiles: a plain style for the OpenMapTiles schema (water, land, roads, buildings).
 *   It has no text labels, because labels need glyph files that may not be on the phone.
 */
export const ONLINE_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

/** OpenFreeMap terms: at most 3,000 tiles and 50 MB per download. */
export const DOWNLOAD_TILE_LIMIT = 3000;
export const DOWNLOAD_BYTE_LIMIT = 50 * 1024 * 1024;
/** OpenMapTiles data stops at z14; deeper zooms reuse those tiles. */
export const DOWNLOAD_MAX_ZOOM = 14;

export type MapFileKind = 'mbtiles' | 'pmtiles';
export type MapTileFormat = 'pbf' | 'png' | 'jpg' | 'webp';

export interface ImportedMapFile {
  id: string;
  name: string;
  kind: MapFileKind;
  format: MapTileFormat;
  /** Absolute path in app storage. */
  path: string;
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] when the file says. */
  bounds: [number, number, number, number] | null;
  bytes: number;
}

export function mapFileSourceUrl(f: Pick<ImportedMapFile, 'kind' | 'path'>): string {
  const p = f.path.startsWith('/') ? f.path : `/${f.path}`;
  return f.kind === 'mbtiles' ? `mbtiles://${p}` : `pmtiles://file://${p}`;
}

const C = {
  background: '#0f1720',
  water: '#16324a',
  land: '#142019',
  park: '#16301f',
  building: '#26303b',
  minor: '#3a4652',
  major: '#6b7785',
  motorway: '#a7762f',
  path: '#4d5a66',
  boundary: '#7a5a8a',
};

type Json = Record<string, unknown>;

function roadLayer(id: string, classes: string[], color: string, width: number[]): Json {
  return {
    id,
    type: 'line',
    source: 'map',
    'source-layer': 'transportation',
    filter: ['in', ['get', 'class'], ['literal', classes]],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': color,
      'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], ...width],
    },
  };
}

/** A complete MapLibre style object for an imported file. */
export function importedMapStyle(f: ImportedMapFile): Json {
  const url = mapFileSourceUrl(f);
  if (f.format !== 'pbf') {
    return {
      version: 8,
      sources: {
        map: { type: 'raster', url, tileSize: 256, minzoom: f.minZoom, maxzoom: f.maxZoom },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': C.background } },
        { id: 'raster', type: 'raster', source: 'map' },
      ],
    };
  }
  return {
    version: 8,
    sources: { map: { type: 'vector', url, minzoom: f.minZoom, maxzoom: f.maxZoom } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': C.background } },
      {
        id: 'landcover',
        type: 'fill',
        source: 'map',
        'source-layer': 'landcover',
        paint: { 'fill-color': C.land },
      },
      {
        id: 'park',
        type: 'fill',
        source: 'map',
        'source-layer': 'park',
        paint: { 'fill-color': C.park },
      },
      {
        id: 'water',
        type: 'fill',
        source: 'map',
        'source-layer': 'water',
        paint: { 'fill-color': C.water },
      },
      {
        id: 'waterway',
        type: 'line',
        source: 'map',
        'source-layer': 'waterway',
        paint: { 'line-color': C.water, 'line-width': 1.2 },
      },
      {
        id: 'building',
        type: 'fill',
        source: 'map',
        'source-layer': 'building',
        minzoom: 13,
        paint: { 'fill-color': C.building },
      },
      roadLayer('road-path', ['path', 'track'], C.path, [12, 0.5, 18, 2]),
      roadLayer('road-minor', ['minor', 'service'], C.minor, [12, 0.5, 18, 8]),
      roadLayer(
        'road-major',
        ['primary', 'secondary', 'tertiary', 'trunk'],
        C.major,
        [8, 0.6, 18, 14]
      ),
      roadLayer('road-motorway', ['motorway'], C.motorway, [6, 0.8, 18, 16]),
      {
        id: 'boundary',
        type: 'line',
        source: 'map',
        'source-layer': 'boundary',
        filter: ['<=', ['get', 'admin_level'], 4],
        paint: { 'line-color': C.boundary, 'line-width': 1, 'line-dasharray': [3, 2] },
      },
    ],
  };
}
