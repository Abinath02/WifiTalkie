import type { MemberRoleValue } from '../../core/identity';
import type { EnginePeerSnapshot, EngineRoomFloorSnapshot } from '../../services/engine';
import { roleLabel } from '../../services/link';
import type { PublicMember } from '../../services/chat';

/** Live presence of a team member, strongest first. */
export type MemberPresence = 'talking' | 'online' | 'nearby' | 'offline';

export interface MemberRow {
  key: string;
  name: string;
  initial: string;
  role: MemberRoleValue;
  roleText: string;
  isSelf: boolean;
  presence: MemberPresence;
  statusText: string;
  shortIdPrefix: string;
  peerIdHex: string;
  /** The viewer is the team admin and this row is someone else (ADR-035). */
  canRemove: boolean;
}

export interface MembersViewInput {
  members: PublicMember[];
  peers: EnginePeerSnapshot[];
  floors: EngineRoomFloorSnapshot[];
  engineRunning: boolean;
  /** True on the admin device: other members get a Remove action. */
  viewerIsAdmin?: boolean;
  /**
   * Members reachable through the hub bridge (ADR-052), peerIdHex -> status text: the hub this
   * phone is linked to, and teammates online at the other site.
   */
  bridged?: ReadonlyMap<string, string>;
}

export interface MembersView {
  rows: MemberRow[];
  onlineCount: number;
  /** Discovered devices that are not in the verified roster (not shown by name). */
  unknownNearby: number;
}

const PRESENCE_ORDER: Record<MemberPresence, number> = {
  talking: 0,
  online: 1,
  nearby: 2,
  offline: 3,
};

const STATUS_TEXT: Record<MemberPresence, string> = {
  talking: 'Talking',
  online: 'Online',
  nearby: 'Nearby',
  offline: 'Offline',
};

/**
 * A live link. `authenticated` stays true after the link closes, so it is only a fallback for
 * engines that do not report `linkOpen`.
 */
function isLinked(peer: EnginePeerSnapshot): boolean {
  return peer.linkOpen !== undefined ? peer.linkOpen : peer.authenticated;
}

function talkingShortIds(floors: EngineRoomFloorSnapshot[]): Set<string> {
  const out = new Set<string>();
  for (const f of floors) {
    if (f.status !== 'IDLE' && f.holderShortIdHex) {
      out.add(f.holderShortIdHex.toLowerCase());
    }
  }
  return out;
}

/**
 * Pure mapping from roster + engine peers/floors to Members rows.
 * - talking: holds the floor in any room (self included).
 * - online: an open link; self is online while the engine runs.
 * - nearby: advertised on the LAN (NSD) but no link; a peer that is still in the table after
 *   its NSD service and link are gone counts as offline.
 * Sorted: self first, then by presence, then by name.
 */
export function deriveMembersView(input: MembersViewInput): MembersView {
  const talking = talkingShortIds(input.floors);
  const peersById = new Map<string, EnginePeerSnapshot>();
  for (const p of input.peers) {
    peersById.set(p.peerIdHex.toLowerCase(), p);
  }

  const rosterIds = new Set<string>();
  const rows: MemberRow[] = input.members.map((m) => {
    const peerId = m.peerIdHex.toLowerCase();
    rosterIds.add(peerId);
    const peer = peersById.get(peerId);
    const bridgedText = input.engineRunning ? input.bridged?.get(peerId) : undefined;
    let presence: MemberPresence;
    if (input.engineRunning && talking.has(m.shortIdHex.toLowerCase())) {
      presence = 'talking';
    } else if (m.isSelf) {
      presence = input.engineRunning ? 'online' : 'offline';
    } else if (input.engineRunning && peer && isLinked(peer)) {
      presence = 'online';
    } else if (bridgedText !== undefined) {
      presence = 'online';
    } else if (input.engineRunning && peer && peer.nsdPresent !== false) {
      presence = 'nearby';
    } else {
      presence = 'offline';
    }
    const name = m.name.trim() || m.shortIdHex.slice(0, 8);
    return {
      key: m.peerIdHex,
      name,
      initial: name.charAt(0).toUpperCase(),
      role: m.role,
      roleText: roleLabel(m.role),
      isSelf: m.isSelf,
      presence,
      statusText:
        m.isSelf && presence !== 'talking'
          ? `You · ${STATUS_TEXT[presence]}`
          : presence === 'online' && bridgedText !== undefined && !(peer && isLinked(peer))
            ? bridgedText
            : STATUS_TEXT[presence],
      shortIdPrefix: m.shortIdHex.slice(0, 8),
      peerIdHex: m.peerIdHex,
      canRemove: input.viewerIsAdmin === true && !m.isSelf,
    };
  });

  rows.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    const byPresence = PRESENCE_ORDER[a.presence] - PRESENCE_ORDER[b.presence];
    if (byPresence !== 0) return byPresence;
    return a.name.localeCompare(b.name);
  });

  const onlineCount = rows.filter(
    (r) => !r.isSelf && (r.presence === 'online' || r.presence === 'talking')
  ).length;
  const unknownNearby = input.engineRunning
    ? input.peers.filter((p) => !rosterIds.has(p.peerIdHex.toLowerCase())).length
    : 0;

  return { rows, onlineCount, unknownNearby };
}
