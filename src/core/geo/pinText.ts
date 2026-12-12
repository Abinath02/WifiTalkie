/**
 * Map pins (ADR-046). Like SOS and files they ride in the signed chat log as CHAT_TEXT: a
 * readable first line ("📍 Gate B") and a last marker line starting with U+2063, which the
 * composer strips, carrying the position and label.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToUtf8Strict,
  utf8ToBytes,
} from '../crypto/primitives';
import { SOS_MARKER_CHAR } from '../sos/sosText';

const MARKER_PREFIX = `${SOS_MARKER_CHAR}WTPIN1:`;
export const PIN_LABEL_MAX_CHARS = 40;

export interface PinRef {
  lat: number;
  lon: number;
  label: string;
}

export function isValidLatLon(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
  );
}

/** One line, no marker char, at most PIN_LABEL_MAX_CHARS characters; "Pin" when empty. */
export function cleanPinLabel(label: string): string {
  const flat = label
    .replace(/[\u0000-\u001f\u007f⁣]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat).slice(0, PIN_LABEL_MAX_CHARS).join('').trim();
  return chars.length > 0 ? chars : 'Pin';
}

/** "9.66123, 80.01234" */
export function formatLatLon(lat: number, lon: number): string {
  // Values that round to zero print as "0.00000", never "-0.00000".
  const f = (v: number) => (Math.abs(v) < 5e-6 ? 0 : v).toFixed(5);
  return `${f(lat)}, ${f(lon)}`;
}

export function encodePinText(pin: PinRef): string {
  if (!isValidLatLon(pin.lat, pin.lon)) throw new RangeError('position out of range');
  const label = cleanPinLabel(pin.label);
  const fields = [pin.lat.toFixed(6), pin.lon.toFixed(6), base64UrlEncode(utf8ToBytes(label))];
  return `📍 ${label}\n${MARKER_PREFIX}${fields.join(':')}`;
}

const NUM_RE = /^-?\d{1,3}\.\d{1,7}$/;

/** The pin in a chat message, or null for anything else. Never throws. */
export function parsePinText(text: string): PinRef | null {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  if (i < 0) return null;
  const parts = text.slice(i + 1 + MARKER_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  const [latS, lonS, labelB64] = parts;
  if (!NUM_RE.test(latS) || !NUM_RE.test(lonS)) return null;
  const lat = Number(latS);
  const lon = Number(lonS);
  if (!isValidLatLon(lat, lon)) return null;
  const bytes = base64UrlDecode(labelB64);
  const label = bytes === null ? null : bytesToUtf8Strict(bytes);
  if (label === null) return null;
  return { lat, lon, label: cleanPinLabel(label) };
}

/** Text for notifications and previews: the first line, no marker. */
export function pinDisplayText(text: string): string {
  const i = text.lastIndexOf(`\n${MARKER_PREFIX}`);
  return i < 0 ? text : text.slice(0, i);
}
