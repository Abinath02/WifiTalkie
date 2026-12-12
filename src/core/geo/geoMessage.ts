import { isValidLatLon } from './pinText';

/**
 * Live position on the GEO link channel (ADR-046). Not logged: positions are short-lived and
 * only go to directly linked teammates.
 *
 * Body (big-endian, 15 B): version(1) | lat·1e7 (i32) | lon·1e7 (i32) | accuracy m (u16) |
 * fix time, unix seconds (u32)
 */
export const GEO_MSG_VERSION = 1;
const LEN = 15;

export interface GeoPosition {
  lat: number;
  lon: number;
  /** Horizontal accuracy in metres (capped at 65535). */
  accuracyM: number;
  /** When the fix was taken (sender clock, unix seconds). */
  atSec: number;
}

export function encodeGeoMessage(p: GeoPosition): Uint8Array {
  if (!isValidLatLon(p.lat, p.lon)) throw new RangeError('position out of range');
  const out = new Uint8Array(LEN);
  const v = new DataView(out.buffer);
  v.setUint8(0, GEO_MSG_VERSION);
  v.setInt32(1, Math.round(p.lat * 1e7));
  v.setInt32(5, Math.round(p.lon * 1e7));
  v.setUint16(9, Math.max(0, Math.min(0xffff, Math.round(p.accuracyM))));
  v.setUint32(11, Math.max(0, Math.min(0xffffffff, Math.floor(p.atSec))));
  return out;
}

/** Null when malformed or out of range. Never throws. */
export function decodeGeoMessage(body: Uint8Array): GeoPosition | null {
  if (body.byteLength !== LEN || body[0] !== GEO_MSG_VERSION) return null;
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const lat = v.getInt32(1) / 1e7;
  const lon = v.getInt32(5) / 1e7;
  if (!isValidLatLon(lat, lon)) return null;
  return { lat, lon, accuracyM: v.getUint16(9), atSec: v.getUint32(11) };
}
