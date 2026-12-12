/**
 * Team radar (ADR-043): places teammates on three rings by how reachable they are, not by
 * physical distance (there is no location yet). Inner ring: an open, authenticated link.
 * Middle ring: seen on this Wi-Fi but not linked. Outer ring: not seen.
 */

export type RadarRing = 0 | 1 | 2;

export interface RadarMemberLike {
  peerIdHex: string;
  shortIdHex: string;
  name: string;
  isSelf: boolean;
}

export interface RadarPeerLike {
  peerIdHex: string;
  authenticated: boolean;
  linkOpen?: boolean;
}

export interface RadarFloorLike {
  status: string;
  holderShortIdHex: string | null;
}

export interface RadarBlip {
  peerIdHex: string;
  name: string;
  ring: RadarRing;
  /** Degrees clockwise from 12 o'clock. */
  angleDeg: number;
  talking: boolean;
  sos: boolean;
}

export const RING_LABELS: Record<RadarRing, string> = {
  0: 'Linked',
  1: 'Seen',
  2: 'Not seen',
};

export function radarBlips(input: {
  members: readonly RadarMemberLike[];
  peers: readonly RadarPeerLike[];
  floors: readonly RadarFloorLike[];
  sosPeerIds: ReadonlySet<string>;
}): RadarBlip[] {
  const peers = new Map(input.peers.map((p) => [p.peerIdHex.toLowerCase(), p]));
  const talkers = new Set(
    input.floors
      .filter((f) => f.status === 'RECEIVING' && f.holderShortIdHex !== null)
      .map((f) => (f.holderShortIdHex as string).toLowerCase())
  );
  const others = input.members
    .filter((m) => !m.isSelf)
    .slice()
    .sort((a, b) => (a.peerIdHex < b.peerIdHex ? -1 : a.peerIdHex > b.peerIdHex ? 1 : 0));
  const step = others.length > 0 ? 360 / others.length : 0;
  return others.map((m, i) => {
    const id = m.peerIdHex.toLowerCase();
    const peer = peers.get(id);
    const ring: RadarRing =
      peer === undefined ? 2 : peer.authenticated && peer.linkOpen !== false ? 0 : 1;
    return {
      peerIdHex: id,
      name: m.name,
      ring,
      // Even spread in a stable order; a fixed offset keeps one member off the label column.
      angleDeg: (i * step + 35) % 360,
      talking: talkers.has(m.shortIdHex.toLowerCase()),
      sos: input.sosPeerIds.has(id),
    };
  });
}

/** Ring radii as a share of the radar radius. */
export const RING_RADIUS: Record<RadarRing, number> = { 0: 0.36, 1: 0.64, 2: 0.9 };

/** Blip centre in a square of `size` px (origin top-left). */
export function blipPosition(
  blip: Pick<RadarBlip, 'ring' | 'angleDeg'>,
  size: number
): { x: number; y: number } {
  const r = (size / 2) * RING_RADIUS[blip.ring];
  const rad = (blip.angleDeg * Math.PI) / 180;
  return { x: size / 2 + r * Math.sin(rad), y: size / 2 - r * Math.cos(rad) };
}

export function radarSummary(blips: readonly RadarBlip[]): string {
  if (blips.length === 0) return 'No teammates yet';
  const linked = blips.filter((b) => b.ring === 0).length;
  return `${linked} of ${blips.length} teammates linked`;
}
