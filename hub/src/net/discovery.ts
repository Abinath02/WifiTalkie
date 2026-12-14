/**
 * DNS-SD discovery record shared with the Android engine (DiscoveryRecord.kt): service
 * `_wifitalkie._tcp`, TXT keys v / pid / udp / tcp / tag, team tag = SHA-256("WT1/disc" || teamId)[0..7].
 */
import { asciiToBytes, concatBytes, hashSha256 } from '../../../src/core/crypto';
import { bytesToHex, hexToBytes } from '../../../src/core/protocol';

export const SERVICE_TYPE = '_wifitalkie._tcp.local';
export const DISCOVERY_VERSION = '1';

export interface DiscoveryRecord {
  peerIdHex: string;
  udpPort: number;
  tcpPort: number;
  teamTagHex: string;
}

const KEYS = ['v', 'pid', 'udp', 'tcp', 'tag'] as const;

export function computeTeamTagHex(teamIdHex: string): string {
  const teamId = hexToBytes(teamIdHex);
  if (teamId.length !== 32) throw new RangeError('teamId must be 32 bytes');
  return bytesToHex(hashSha256(concatBytes(asciiToBytes('WT1/disc'), teamId)).slice(0, 8));
}

export function encodeDiscoveryTxt(rec: DiscoveryRecord): Map<string, Uint8Array> {
  return new Map<string, Uint8Array>([
    ['v', asciiToBytes(DISCOVERY_VERSION)],
    ['pid', asciiToBytes(rec.peerIdHex)],
    ['udp', asciiToBytes(String(rec.udpPort))],
    ['tcp', asciiToBytes(String(rec.tcpPort))],
    ['tag', asciiToBytes(rec.teamTagHex)],
  ]);
}

function isLowerHex(s: string, len: number): boolean {
  return s.length === len && /^[0-9a-f]+$/.test(s);
}

function ascii(b: Uint8Array): string | null {
  let s = '';
  for (const c of b) {
    if (c < 0x20 || c > 0x7e) return null;
    s += String.fromCharCode(c);
  }
  return s;
}

function port(b: Uint8Array): number | null {
  const s = ascii(b);
  if (s === null || !/^[1-9][0-9]{0,4}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : null;
}

/** Same strict rules as the Android decoder: exactly the five keys, lowercase, valid values. */
export function decodeDiscoveryTxt(txt: Map<string, Uint8Array | null>): DiscoveryRecord | null {
  if (txt.size !== KEYS.length) return null;
  for (const [k, v] of txt) {
    if (!(KEYS as readonly string[]).includes(k) || v === null || v.length === 0) return null;
  }
  if (ascii(txt.get('v')!) !== DISCOVERY_VERSION) return null;
  const peerIdHex = ascii(txt.get('pid')!);
  const teamTagHex = ascii(txt.get('tag')!);
  const udpPort = port(txt.get('udp')!);
  const tcpPort = port(txt.get('tcp')!);
  if (peerIdHex === null || !isLowerHex(peerIdHex, 64)) return null;
  if (teamTagHex === null || !isLowerHex(teamTagHex, 16)) return null;
  if (udpPort === null || tcpPort === null) return null;
  return { peerIdHex, udpPort, tcpPort, teamTagHex };
}
