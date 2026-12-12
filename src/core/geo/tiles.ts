/** Web-Mercator tile math for offline area downloads (ADR-046). Pure. */

export interface LatLonBounds {
  /** South-west and north-east corners. */
  south: number;
  west: number;
  north: number;
  east: number;
}

const MAX_LAT = 85.05112878;

function tileX(lon: number, z: number): number {
  const n = 2 ** z;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

function tileY(lat: number, z: number): number {
  const n = 2 ** z;
  const l = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(l) + 1 / Math.cos(l)) / Math.PI) / 2) * n;
  return Math.min(n - 1, Math.max(0, Math.floor(y)));
}

/** Tiles covering the bounds at one zoom level. */
export function tilesAtZoom(b: LatLonBounds, z: number): number {
  const w = tileX(b.west, z);
  const e = tileX(b.east, z);
  const n = tileY(b.north, z);
  const s = tileY(b.south, z);
  const cols = e >= w ? e - w + 1 : 2 ** z - w + e + 1; // across the antimeridian
  return cols * (s - n + 1);
}

/** Tiles covering the bounds for every zoom from minZoom to maxZoom (inclusive). */
export function tileCount(b: LatLonBounds, minZoom: number, maxZoom: number): number {
  let total = 0;
  for (let z = minZoom; z <= maxZoom; z += 1) total += tilesAtZoom(b, z);
  return total;
}

/**
 * The deepest zoom (at most `wantMax`) whose download from `minZoom` stays within `limit`
 * tiles, or null when even `minZoom` alone is too many (the area is too big).
 */
export function chooseMaxZoom(
  b: LatLonBounds,
  minZoom: number,
  wantMax: number,
  limit: number
): number | null {
  let best: number | null = null;
  let total = 0;
  for (let z = minZoom; z <= wantMax; z += 1) {
    total += tilesAtZoom(b, z);
    if (total > limit) break;
    best = z;
  }
  return best;
}

/** Straight-line distance in metres (haversine). */
export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}
