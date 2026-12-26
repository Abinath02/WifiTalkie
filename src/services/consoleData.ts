/**
 * Web console data (ADR-048, ADR-053, ADR-066): what /api/state, /api/map, /api/chat and /api/field
 * return. Shared by
 * the laptop hub and by a phone serving the console. Public state only: no keys, seeds or
 * certificates.
 */
import { fieldDisplayText, parseFieldText } from '../core/fields';
import { parseFileText, fileDisplayText } from '../core/files';
import { collectPins, parsePinText, pinDisplayText, type MapPin } from '../core/geo';
import type { PublicIdentityState } from '../core/identity';
import { parseSosText, sosDisplayText, type SosAlert } from '../core/sos';
import { deriveMembersView, type MemberRow } from '../ui/components/membersView';

import type { PublicMember, PublicTimelineMessage } from './chat';
import {
  consoleFieldAction,
  consoleFieldState,
  type ConsoleFieldReply,
  type ConsoleFieldSource,
  type ConsoleFieldState,
} from './consoleField';
import {
  consoleFile,
  parseUploadMeta,
  uploadText,
  type ConsoleFile,
  type ConsoleFileSource,
} from './consoleFiles';
import type { EnginePeerSnapshot } from './engine';
import type { TeamPosition } from './geoShare';
import type { BridgeHubStatus } from './hubBridge';
import { roleLabel } from './link';

export type ConsoleTopic = 'state' | 'chat' | 'map' | 'field';

export interface ConsoleMessage {
  roomId: number;
  id: string;
  author: string;
  isSelf: boolean;
  claimedAt: number;
  kind: 'text' | 'sos' | 'pin' | 'file';
  text: string;
  /** Photo or file (ADR-069), on `file` messages. */
  file?: ConsoleFile;
}

export interface ConsoleState {
  hub: {
    status: PublicIdentityState['status'] | 'pinned';
    /** 'laptop' (Node hub) or 'phone' (phone hub mode). */
    kind: 'laptop' | 'phone';
    name: string | null;
    role: string;
    teamName: string | null;
    fingerprint: string | null;
    shortId: string | null;
    ip: string;
    tcpPort: number;
    udpPort: number;
    links: number;
  };
  /** Other hubs linked over the internet bridge. */
  bridges: { name: string; dialled: boolean; connected: boolean; remoteOnline: number }[];
  rooms: { roomId: number; epoch: number; label: string }[];
  members: (MemberRow & { talkingRoomId: number | null })[];
  onlineCount: number;
  unknownNearby: number;
  sos: (SosAlert & { author: string })[];
  talkers: { roomId: number; name: string; shortId: string; sinceMs: number }[];
}

export interface ConsoleMapState {
  positions: {
    peerIdHex: string;
    name: string;
    lat: number;
    lon: number;
    accuracyM: number;
    ageMs: number;
  }[];
  pins: (MapPin & { roomId: number })[];
}

/** A channel's current floor holder, as the serving device sees it. */
export interface ConsoleTalker {
  roomId: number;
  holderShortIdHex: string;
  /** True when the serving device itself holds the floor. */
  local: boolean;
  priority: number;
  sinceMs: number;
}

type Res<T> = { ok: true; value: T } | { ok: false; error: { code: string } };

/** Everything the console reads, from the laptop hub or a phone. */
export interface ConsoleSource {
  kind: 'laptop' | 'phone';
  /** How the serving device names itself in chat and SOS ("Hub", "Phone hub"). */
  selfLabel: string;
  identity: { getPublicState(): Promise<Res<PublicIdentityState>> };
  chat: {
    timeline(
      roomId: number,
      before: undefined,
      limit: number
    ): Promise<Res<{ messages: PublicTimelineMessage[] }>>;
    sendText(roomId: number, text: string): Promise<Res<unknown>>;
  };
  members(): PublicMember[];
  peers(): EnginePeerSnapshot[];
  talkers(): ConsoleTalker[];
  bridges(): BridgeHubStatus[];
  remoteOnline(): Set<string>;
  sosAlerts(): SosAlert[];
  positions(): TeamPosition[];
  /** The site board (ADR-066). */
  field: ConsoleFieldSource;
  /** Photos and files (ADR-069). */
  files: ConsoleFileSource;
  net(): { ip: string; tcpPort: number; udpPort: number; links: number };
  /** Laptop hub only: a previewed invite while joining. */
  pinned?(): { teamName: string; fingerprint: string } | null;
  nowMs?(): number;
}

export class ConsoleData {
  private readonly src: ConsoleSource;

  public constructor(src: ConsoleSource) {
    this.src = src;
  }

  public async consoleState(): Promise<ConsoleState> {
    const src = this.src;
    const pubRes = await src.identity.getPublicState();
    const pub = pubRes.ok ? pubRes.value : null;
    const pinned = src.pinned?.() ?? null;
    const status: ConsoleState['hub']['status'] =
      pub && pub.status !== 'none' ? pub.status : pinned ? 'pinned' : 'none';
    const members = src.members();
    const talkers = src.talkers();
    const floors = talkers.map((t) => ({
      roomId: t.roomId,
      status: t.local ? ('TALKING' as const) : ('RECEIVING' as const),
      holderShortIdHex: t.holderShortIdHex,
      priority: t.priority,
    }));
    const view = deriveMembersView({
      members,
      peers: src.peers(),
      floors,
      engineRunning: true,
    });
    const nameByShort = new Map(members.map((m) => [m.shortIdHex, m.name]));
    const linkedHubs = new Set(
      src
        .bridges()
        .filter((b) => b.connected)
        .map((b) => b.peerIdHex)
    );
    // Teammates linked to a hub at another site count as online here too.
    const remote = src.remoteOnline();
    const rows = view.rows.map((r) => {
      if (r.isSelf || (r.presence !== 'offline' && r.presence !== 'nearby')) return r;
      const id = r.peerIdHex.toLowerCase();
      if (remote.has(id))
        return { ...r, presence: 'online' as const, statusText: 'Online via bridge' };
      if (linkedHubs.has(id))
        return { ...r, presence: 'online' as const, statusText: 'Online · hub link' };
      return r;
    });
    const nameOfPeer = (id: string) =>
      members.find((m) => m.peerIdHex.toLowerCase() === id)?.name ?? id.slice(0, 8);
    const net = src.net();
    return {
      hub: {
        status,
        kind: src.kind,
        name: pub?.name ?? null,
        role: roleLabel(pub?.role ?? null),
        teamName: pub?.teamName ?? pinned?.teamName ?? null,
        fingerprint: pub?.fingerprint ?? pinned?.fingerprint ?? null,
        shortId: pub?.deviceShortId ?? null,
        ...net,
      },
      bridges: src.bridges().map((b) => ({
        name: nameOfPeer(b.peerIdHex),
        dialled: b.dialled,
        connected: b.connected,
        remoteOnline: b.remoteOnline.length,
      })),
      rooms: (pub?.rooms ?? []).map((r) => ({
        roomId: r.roomId,
        epoch: r.epoch,
        label: `Ch ${r.roomId}`,
      })),
      members: rows.map((r) => {
        const short = members.find((m) => m.peerIdHex === r.peerIdHex)?.shortIdHex;
        return {
          ...r,
          talkingRoomId: talkers.find((t) => t.holderShortIdHex === short)?.roomId ?? null,
        };
      }),
      onlineCount: rows.filter(
        (r) => !r.isSelf && (r.presence === 'online' || r.presence === 'talking')
      ).length,
      unknownNearby: view.unknownNearby,
      sos: src.sosAlerts().map((a) => ({
        ...a,
        author: a.isSelf ? src.selfLabel : (a.authorName ?? a.authorPeerId.slice(0, 8)),
      })),
      talkers: talkers.map((t) => ({
        roomId: t.roomId,
        name: nameByShort.get(t.holderShortIdHex) ?? t.holderShortIdHex.slice(0, 8),
        shortId: t.holderShortIdHex.slice(0, 8),
        sinceMs: t.sinceMs,
      })),
    };
  }

  /** Display name for an 8-byte sender id (talkers, busy / floor-lost notices). */
  public nameOfShortId(shortIdHex: string): string {
    const id = shortIdHex.toLowerCase();
    return this.src.members().find((m) => m.shortIdHex === id)?.name ?? id.slice(0, 8);
  }

  public async timeline(roomId: number, limit = 100): Promise<ConsoleMessage[] | null> {
    const res = await this.src.chat.timeline(roomId, undefined, Math.min(Math.max(limit, 1), 200));
    if (!res.ok) return null;
    const rows = await Promise.all(
      res.value.messages.map(async (m) => {
        const row = toConsoleMessage(m, this.src.selfLabel);
        const file = row.kind === 'file' ? await consoleFile(this.src.files, m) : null;
        return file === null ? row : { ...row, file };
      })
    );
    return rows.sort((a, b) => a.claimedAt - b.claimedAt);
  }

  /** The browser wants a file that is not on this device: a big one, or one that was deleted. */
  public async fetchFile(
    roomId: number,
    hash: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const res = await this.src.chat.timeline(roomId, undefined, 200);
    // Size and author come from the signed message, not from the browser.
    for (const m of res.ok ? res.value.messages : []) {
      const ref = parseFileText(m.text)?.ref;
      if (ref?.hash !== hash) continue;
      await this.src.files.fetch(ref, m.isSelf ? null : m.authorPeerId);
      return { ok: true };
    }
    return { ok: false, error: 'That file is not in this channel any more.' };
  }

  /** Sends a file that the console server has put into the store. `meta`: see ConsoleUpload. */
  public async sendFile(
    meta: string,
    put: { hash: string; size: number }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const upload = parseUploadMeta(meta);
    const text = upload === null ? null : uploadText(upload, put);
    if (upload === null || text === null)
      return { ok: false, error: 'That file could not be sent.' };
    const res = await this.send(upload.roomId, text);
    if (res.ok) this.src.files.sent(put.hash, put.size);
    return res;
  }

  public async sendText(
    roomId: number,
    text: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const clean = text.trim();
    if (clean.length === 0 || clean.length > 2000)
      return { ok: false, error: 'Message must be 1 to 2000 characters.' };
    if (
      parseSosText(clean) ||
      parseFileText(clean) ||
      parsePinText(clean) ||
      parseFieldText(clean)
    ) {
      return { ok: false, error: 'That message format is reserved.' };
    }
    return this.send(roomId, clean);
  }

  private async send(
    roomId: number,
    text: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const res = await this.src.chat.sendText(roomId, text);
    if (!res.ok)
      return {
        ok: false,
        error:
          res.error.code === 'ROOM_UNKNOWN'
            ? `The ${this.src.selfLabel.toLowerCase()} has no key for that channel.`
            : 'Could not send.',
      };
    return { ok: true };
  }

  public fieldState(): ConsoleFieldState {
    return consoleFieldState(this.src.field, this.src.kind, Math.floor(this.nowMs() / 1000));
  }

  public fieldAction(body: Record<string, unknown>): Promise<ConsoleFieldReply> {
    return consoleFieldAction(this.src.field, this.src.kind, body);
  }

  public async mapState(): Promise<ConsoleMapState> {
    const names = new Map(this.src.members().map((m) => [m.peerIdHex, m.name]));
    const now = this.nowMs();
    const positions = this.src.positions().map((p) => ({
      peerIdHex: p.peerIdHex,
      name: names.get(p.peerIdHex) ?? p.peerIdHex.slice(0, 8),
      lat: p.lat,
      lon: p.lon,
      accuracyM: p.accuracyM,
      ageMs: Math.max(0, now - p.receivedMs),
    }));
    const pins: (MapPin & { roomId: number })[] = [];
    for (const roomId of await this.roomIds()) {
      const res = await this.src.chat.timeline(roomId, undefined, 200);
      if (!res.ok) continue;
      for (const pin of collectPins(res.value.messages, 100)) {
        pins.push({ ...pin, author: pin.isSelf ? this.src.selfLabel : pin.author, roomId });
      }
    }
    return { positions, pins };
  }

  private nowMs(): number {
    return this.src.nowMs?.() ?? Date.now();
  }

  private async roomIds(): Promise<number[]> {
    const res = await this.src.identity.getPublicState();
    if (!res.ok || res.value.status === 'none') return [];
    return Array.from(new Set(res.value.rooms.map((r) => r.roomId))).sort((a, b) => a - b);
  }
}

export function toConsoleMessage(m: PublicTimelineMessage, selfLabel: string): ConsoleMessage {
  const sos = parseSosText(m.text);
  const kind: ConsoleMessage['kind'] = sos
    ? 'sos'
    : parsePinText(m.text)
      ? 'pin'
      : parseFileText(m.text)
        ? 'file'
        : 'text';
  const text =
    kind === 'sos'
      ? sosDisplayText(m.text)
      : kind === 'pin'
        ? pinDisplayText(m.text)
        : kind === 'file'
          ? fileDisplayText(m.text)
          : fieldDisplayText(m.text);
  return {
    roomId: m.roomId,
    id: m.entryHashPrefix,
    author: m.isSelf ? selfLabel : (m.authorName ?? m.authorPeerId.slice(0, 8)),
    isSelf: m.isSelf,
    claimedAt: m.claimedAt,
    kind,
    text,
  };
}
