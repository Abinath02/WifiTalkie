/**
 * The hub: a team member that runs on a laptop / Raspberry Pi and serves the web console.
 * It reuses the app's services unchanged (LinkService, ChatService, LinkSync, KeyDist, GeoShare,
 * SosWatcher) over NodeEngine, and exposes only public state to the console: no keys, seeds or
 * certificates leave this process.
 */
import { join } from 'node:path';

import { randomBytes } from 'node:crypto';

import { type RandomSource } from '../../src/core/crypto';
import { parseFileText, fileDisplayText } from '../../src/core/files';
import { collectPins, parsePinText, pinDisplayText, type MapPin } from '../../src/core/geo';
import { IdentityService, type PublicIdentityState } from '../../src/core/identity';
import { parseSosText, sosDisplayText, type SosAlert } from '../../src/core/sos';
import { openNodeSqlDatabase } from '../../src/data/testing/nodeSqliteAdapter';
import {
  ChatService,
  type PublicMember,
  type PublicTimelineMessage,
} from '../../src/services/chat';
import { systemClock } from '../../src/services/clock';
import { GeoShareService, type TeamPosition } from '../../src/services/geoShare';
import { KeyDistributionService } from '../../src/services/keyDist';
import { LinkService, roleLabel } from '../../src/services/link';
import { LinkSyncService } from '../../src/services/linkSync';
import { SosWatcher } from '../../src/services/sos';
import { deriveMembersView, type MemberRow } from '../../src/ui/components/membersView';

import { FloorSeqFile } from './floorSeqFile';
import { Bridge, type BridgeTarget } from './net/bridge';
import type { MdnsTransport } from './net/mdns';
import { NodeEngine } from './nodeEngine';
import { SecretFileStore } from './secretFile';

export interface HubConfig {
  dataDir: string;
  interfaceIp: string;
  tcpPort: number;
  udpPort: number;
  instanceSuffix: string;
  log: (msg: string) => void;
  /** Tests inject an in-memory mDNS bus instead of the multicast socket. */
  mdnsTransport?: MdnsTransport;
  /** Remote hubs to dial over the internet (`--bridge`, ADR-050). */
  bridges?: readonly BridgeTarget[];
  /** Default true. False makes this hub behave like a phone on the link (tests use it). */
  bridgeEnabled?: boolean;
}

export type HubTopic = 'state' | 'chat' | 'map';

export interface ConsoleMessage {
  roomId: number;
  id: string;
  author: string;
  isSelf: boolean;
  claimedAt: number;
  kind: 'text' | 'sos' | 'pin' | 'file';
  text: string;
}

export interface ConsoleState {
  hub: {
    status: PublicIdentityState['status'] | 'pinned';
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

const nodeRandom: RandomSource = {
  bytes(n: number): Uint8Array {
    return new Uint8Array(randomBytes(n));
  },
};

export class Hub {
  public readonly identity: IdentityService;
  public readonly engine: NodeEngine;
  public readonly link: LinkService;
  public readonly chat: ChatService;
  private readonly linkSync: LinkSyncService;
  private readonly keyDist: KeyDistributionService;
  private readonly geo: GeoShareService;
  private readonly sosWatcher: SosWatcher;
  public readonly bridge: Bridge;
  private readonly cfg: HubConfig;
  private readonly listeners = new Set<(topic: HubTopic) => void>();
  private servicesStarted = false;
  private stopped = false;
  private members: PublicMember[] = [];
  private sosAlerts: SosAlert[] = [];
  private pinned: { teamName: string; fingerprint: string } | null = null;

  public constructor(cfg: HubConfig) {
    this.cfg = cfg;
    this.identity = new IdentityService({
      store: new SecretFileStore(join(cfg.dataDir, 'secrets.json')),
      rng: nodeRandom,
      clock: systemClock,
    });
    this.engine = new NodeEngine({
      interfaceIp: cfg.interfaceIp,
      tcpPort: cfg.tcpPort,
      udpPort: cfg.udpPort,
      instanceSuffix: cfg.instanceSuffix,
      log: cfg.log,
      mdnsTransport: cfg.mdnsTransport,
      floorSeqStore: new FloorSeqFile(join(cfg.dataDir, 'floorseq.json')),
    });
    this.link = new LinkService({
      identityService: this.identity,
      bridge: this.engine,
      rng: nodeRandom,
      clock: systemClock,
    });
    this.chat = new ChatService({
      identityService: this.identity,
      openDatabase: async (name) => openNodeSqlDatabase(join(cfg.dataDir, name)),
      deleteDatabase: async () => undefined,
      clock: systemClock,
      dbName: 'hub_chat.db',
    });
    this.linkSync = new LinkSyncService({
      link: this.link,
      chat: this.chat,
      nowMs: () => Date.now(),
    });
    this.keyDist = new KeyDistributionService({
      link: this.link,
      identity: this.identity,
      chat: this.chat,
    });
    this.geo = new GeoShareService({ link: this.link });
    for (const t of cfg.bridges ?? []) this.engine.addStaticPeer(t.peerIdHex, t.host, t.port);
    this.bridge = new Bridge({
      link: this.link,
      floor: this.engine.floor,
      sync: {
        subscribeLogChanged: (l) => this.chat.subscribeTimeline(l),
        requestSync: (linkId) => this.linkSync.requestSync(linkId),
      },
      targets: cfg.bridges,
      onChange: () => this.notify('state'),
      log: cfg.log,
    });
    this.sosWatcher = new SosWatcher({
      roomIds: () => this.roomIds(),
      latest: async (roomId) => {
        const res = await this.chat.timeline(roomId, undefined, 50);
        return res.ok ? res.value.messages : [];
      },
      nowSec: () => Math.floor(Date.now() / 1000),
      onActive: (alerts) => {
        this.sosAlerts = alerts;
        this.notify('state');
      },
      postAlarm: async (alarm) => this.cfg.log(`SOS ALERT: ${alarm.title} - ${alarm.text}`),
      cancelAlarm: () => undefined,
    });
  }

  public subscribe(listener: (topic: HubTopic) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public async start(): Promise<void> {
    this.engine.addListener((e) => {
      this.link.handleEngineEvent(e);
      if (e.type === 'peers' || e.type === 'linkEstablished' || e.type === 'linkClosed')
        this.notify('state');
    });
    this.engine.floor.onChange(() => this.notify('state'));
    await this.engine.start();
    await this.syncIfMember();
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.bridge.stop();
    this.linkSync.stop();
    this.keyDist.stop();
    this.geo.stop();
    this.engine.stop();
    // Let in-flight sync / refresh work finish before the database goes away.
    await new Promise((r) => setTimeout(r, 300));
    await this.sosWatcher.refresh().catch(() => undefined);
    await this.chat.close();
  }

  // ---- onboarding (same steps as a phone joining: invite -> join request -> welcome) ----

  public async previewInvite(
    text: string
  ): Promise<{ ok: true; teamName: string; fingerprint: string } | { ok: false; error: string }> {
    const res = this.identity.parseInvite(text.trim());
    if (!res.ok) return { ok: false, error: 'That is not a valid team invite.' };
    return { ok: true, teamName: res.value.teamName, fingerprint: res.value.fingerprint };
  }

  /** Pins the previewed invite's team and returns this hub's join request for the admin. */
  public async confirmAndRequest(
    name: string
  ): Promise<{ ok: true; requestText: string } | { ok: false; error: string }> {
    const confirmed = await this.identity.confirmInvite();
    if (!confirmed.ok) return { ok: false, error: 'Paste and check the invite first.' };
    this.pinned = { teamName: confirmed.value.teamName, fingerprint: confirmed.value.fingerprint };
    return this.joinRequest(name);
  }

  public async joinRequest(
    name: string
  ): Promise<{ ok: true; requestText: string } | { ok: false; error: string }> {
    const req = await this.identity.createJoinRequest(name.trim());
    if (!req.ok)
      return {
        ok: false,
        error:
          req.error.code === 'INVALID_NAME'
            ? 'Name must be 1 to 32 characters.'
            : 'Could not create the join request.',
      };
    this.notify('state');
    return { ok: true, requestText: req.value.requestText };
  }

  public async acceptWelcome(text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const res = await this.identity.acceptWelcome(text.trim());
    if (!res.ok)
      return {
        ok: false,
        error: 'That welcome code was not accepted. Ask the admin for a new one.',
      };
    this.pinned = null;
    // Same as the app: a fresh member's own chat stream starts with this database.
    await this.chat.markIdentityBornWithDb();
    await this.syncIfMember();
    this.notify('state');
    return { ok: true };
  }

  // ---- console data (public only) ----

  public async consoleState(): Promise<ConsoleState> {
    const pubRes = await this.identity.getPublicState();
    const pub = pubRes.ok ? pubRes.value : null;
    const status: ConsoleState['hub']['status'] =
      pub && pub.status !== 'none' ? pub.status : this.pinned ? 'pinned' : 'none';
    const talkers = this.engine.floor.list();
    const floors = talkers.map((t) => ({
      roomId: t.roomId,
      status: t.local ? ('TALKING' as const) : ('RECEIVING' as const),
      holderShortIdHex: t.holderShortIdHex,
      priority: t.priority,
    }));
    const view = deriveMembersView({
      members: this.members,
      peers: this.engine.peerSnapshot(),
      floors,
      engineRunning: true,
    });
    const nameByShort = new Map(this.members.map((m) => [m.shortIdHex, m.name]));
    // Teammates linked to a hub at another site count as online here too.
    const remote = this.bridge.remoteOnline();
    const rows = view.rows.map((r) =>
      !r.isSelf && (r.presence === 'offline' || r.presence === 'nearby') && remote.has(r.peerIdHex)
        ? { ...r, presence: 'online' as const, statusText: 'Online via bridge' }
        : r
    );
    const nameOfPeer = (id: string) =>
      this.members.find((m) => m.peerIdHex === id)?.name ?? id.slice(0, 8);
    const rooms = (pub?.rooms ?? []).map((r) => ({
      roomId: r.roomId,
      epoch: r.epoch,
      label: `Ch ${r.roomId}`,
    }));
    return {
      hub: {
        status,
        name: pub?.name ?? null,
        role: roleLabel(pub?.role ?? null),
        teamName: pub?.teamName ?? this.pinned?.teamName ?? null,
        fingerprint: pub?.fingerprint ?? this.pinned?.fingerprint ?? null,
        shortId: pub?.deviceShortId ?? null,
        ip: this.cfg.interfaceIp,
        tcpPort: this.engine.tcpPort,
        udpPort: this.engine.udpPort,
        links: this.engine.linkStats().establishedLinks,
      },
      bridges: this.bridge.status().map((b) => ({
        name: nameOfPeer(b.peerIdHex),
        dialled: b.dialled,
        connected: b.connected,
        remoteOnline: b.remoteOnline.length,
      })),
      rooms,
      members: rows.map((r) => ({
        ...r,
        talkingRoomId:
          talkers.find(
            (t) =>
              t.holderShortIdHex ===
              this.members.find((m) => m.peerIdHex === r.peerIdHex)?.shortIdHex
          )?.roomId ?? null,
      })),
      onlineCount: rows.filter(
        (r) => !r.isSelf && (r.presence === 'online' || r.presence === 'talking')
      ).length,
      unknownNearby: view.unknownNearby,
      sos: this.sosAlerts.map((a) => ({
        ...a,
        author: a.isSelf ? 'Hub' : (a.authorName ?? a.authorPeerId.slice(0, 8)),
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
    return this.members.find((m) => m.shortIdHex === id)?.name ?? id.slice(0, 8);
  }

  public async timeline(roomId: number, limit = 100): Promise<ConsoleMessage[] | null> {
    const res = await this.chat.timeline(roomId, undefined, Math.min(Math.max(limit, 1), 200));
    if (!res.ok) return null;
    return res.value.messages.map(toConsoleMessage).sort((a, b) => a.claimedAt - b.claimedAt);
  }

  public async sendText(
    roomId: number,
    text: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const clean = text.trim();
    if (clean.length === 0 || clean.length > 2000)
      return { ok: false, error: 'Message must be 1 to 2000 characters.' };
    if (parseSosText(clean) || parseFileText(clean) || parsePinText(clean)) {
      return { ok: false, error: 'That message format is reserved.' };
    }
    const res = await this.chat.sendText(roomId, clean);
    if (!res.ok)
      return {
        ok: false,
        error:
          res.error.code === 'ROOM_UNKNOWN'
            ? 'The hub has no key for that channel.'
            : 'Could not send.',
      };
    return { ok: true };
  }

  public async mapState(): Promise<ConsoleMapState> {
    const names = new Map(this.members.map((m) => [m.peerIdHex, m.name]));
    const now = Date.now();
    const positions = this.geo.list().map((p: TeamPosition) => ({
      peerIdHex: p.peerIdHex,
      name: names.get(p.peerIdHex) ?? p.peerIdHex.slice(0, 8),
      lat: p.lat,
      lon: p.lon,
      accuracyM: p.accuracyM,
      ageMs: Math.max(0, now - p.receivedMs),
    }));
    const pins: (MapPin & { roomId: number })[] = [];
    for (const roomId of await this.roomIds()) {
      const res = await this.chat.timeline(roomId, undefined, 200);
      if (!res.ok) continue;
      for (const pin of collectPins(res.value.messages, 100)) {
        pins.push({ ...pin, author: pin.isSelf ? 'Hub' : pin.author, roomId });
      }
    }
    return { positions, pins };
  }

  // ---- internals ----

  private async roomIds(): Promise<number[]> {
    const res = await this.identity.getPublicState();
    if (!res.ok || res.value.status === 'none') return [];
    return Array.from(new Set(res.value.rooms.map((r) => r.roomId))).sort((a, b) => a - b);
  }

  private async syncIfMember(): Promise<void> {
    const res = await this.identity.getPublicState();
    if (!res.ok || res.value.status === 'none') return;
    const synced = await this.link.syncIdentityToEngine(true);
    if (!synced.ok) {
      this.cfg.log(`hub: identity sync failed (${synced.reason})`);
      return;
    }
    // The engine's own peers event can land before LinkService has recorded our peerId (it is set
    // after the room keys are pushed), which would skip auto-connect; hand it a fresh snapshot now.
    this.link.handlePeersUpdated(this.engine.peerSnapshot());
    if (!this.servicesStarted) {
      this.servicesStarted = true;
      this.linkSync.start();
      this.keyDist.start();
      this.geo.start();
      if (this.cfg.bridgeEnabled !== false) this.bridge.start();
      this.keyDist.subscribe(() => {
        if (this.stopped) return;
        this.chat.invalidateIdentityContext();
        this.background(this.sosWatcher.refresh());
        this.background(this.refreshMembers());
        this.notify('state');
      });
      this.chat.subscribeTimeline(() => {
        if (this.stopped) return;
        this.background(this.sosWatcher.refresh());
        this.background(this.refreshMembers());
        this.notify('chat');
        this.notify('map');
      });
      this.geo.subscribe(() => this.notify('map'));
      this.link.subscribeLifecycle(() => {
        if (!this.stopped) this.background(this.refreshMembers());
      });
    }
    await this.refreshMembers();
    this.background(this.sosWatcher.refresh());
    this.cfg.log(
      `hub: online as ${res.value.name ?? 'hub'} in team ${res.value.teamName ?? '?'} (${roleLabel(res.value.role)})`
    );
  }

  private async refreshMembers(): Promise<void> {
    const res = await this.chat.getMembers();
    if (!res.ok) return;
    const key = (list: PublicMember[]) =>
      list.map((m) => `${m.peerIdHex}:${m.name}:${m.role}`).join(',');
    if (key(res.value) === key(this.members)) return;
    this.members = res.value;
    this.notify('state');
  }

  /** Fire-and-forget work: a failure is logged, never an unhandled rejection. */
  private background(p: Promise<unknown>): void {
    p.catch((err: unknown) => {
      if (!this.stopped)
        this.cfg.log(
          `hub: background task failed: ${err instanceof Error ? err.message : String(err)}`
        );
    });
  }

  private notify(topic: HubTopic): void {
    for (const l of this.listeners) {
      try {
        l(topic);
      } catch {
        // isolate console listeners
      }
    }
  }
}

function toConsoleMessage(m: PublicTimelineMessage): ConsoleMessage {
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
          : m.text;
  return {
    roomId: m.roomId,
    id: m.entryHashPrefix,
    author: m.isSelf ? 'Hub' : (m.authorName ?? m.authorPeerId.slice(0, 8)),
    isSelf: m.isSelf,
    claimedAt: m.claimedAt,
    kind,
    text,
  };
}
