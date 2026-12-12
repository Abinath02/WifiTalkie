import { parsePinText } from './pinText';

export interface PinMessageLike {
  entryHashPrefix: string;
  authorName: string | null;
  isSelf: boolean;
  claimedAt: number;
  text: string;
}

export interface MapPin {
  id: string;
  lat: number;
  lon: number;
  label: string;
  author: string;
  isSelf: boolean;
  claimedAt: number;
}

/** Pins in a channel's messages, newest first, at most `max`. */
export function collectPins(messages: readonly PinMessageLike[], max = 100): MapPin[] {
  const out: MapPin[] = [];
  for (const m of [...messages].sort((a, b) => b.claimedAt - a.claimedAt)) {
    const p = parsePinText(m.text);
    if (p === null) continue;
    out.push({
      id: m.entryHashPrefix,
      lat: p.lat,
      lon: p.lon,
      label: p.label,
      author: m.isSelf ? 'You' : (m.authorName ?? 'Teammate'),
      isSelf: m.isSelf,
      claimedAt: m.claimedAt,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** "8 m", "350 m", "1.2 km" */
export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

/** "now", "40 s ago", "3 min ago" */
export function formatAge(ms: number): string {
  if (ms < 10_000) return 'now';
  if (ms < 60_000) return `${Math.floor(ms / 1000)} s ago`;
  return `${Math.floor(ms / 60_000)} min ago`;
}
