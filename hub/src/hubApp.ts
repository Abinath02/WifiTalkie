/**
 * The hub: a team member that runs on a laptop / Raspberry Pi and serves the web console.
 * It reuses the app's services unchanged (LinkService, ChatService, LinkSync, KeyDist, GeoShare,
 * SosWatcher) over NodeEngine, and exposes only public state to the console: no keys, seeds or
 * certificates leave this process.
 */
import { join } from 'node:path';

import { randomBytes } from 'node:crypto';

import { type RandomSource } from '../../src/core/crypto';
import { IdentityService } from '../../src/core/identity';
import { EMPTY_FIELD_STATUS, type FieldMember, type FieldStatus } from '../../src/core/fields';
import type { TimelineKey } from '../../src/core/log';
import { type SosAlert } from '../../src/core/sos';
import { openNodeSqlDatabase } from '../../src/data/testing/nodeSqliteAdapter';
import { ChatService, type PublicMember } from '../../src/services/chat';
import { systemClock } from '../../src/services/clock';
import {
  ConsoleData,
  type ConsoleMapState,
  type ConsoleMessage,
  type ConsoleState,
  type ConsoleTopic,
} from '../../src/services/consoleData';
import type { ConsoleFieldReply, ConsoleFieldState } from '../../src/services/consoleField';
import { watchFileStates } from '../../src/services/consoleFiles';
import { FieldWatcher } from '../../src/services/fieldWatcher';
import { FileWatcher } from '../../src/services/files';
import { FileTransferService } from '../../src/services/fileTransfer';
import { GeoShareService } from '../../src/services/geoShare';
import { KeyDistributionService } from '../../src/services/keyDist';
import { LinkService, roleLabel } from '../../src/services/link';
import { LinkSyncService } from '../../src/services/linkSync';
import { SosWatcher } from '../../src/services/sos';
import { FileStorage, KEEP_DAYS_KEY, type KeepDays } from '../../src/services/storage';

import { FileStore } from './fileStore';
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
  /** Days to keep files from teammates (ADR-068); 90 when not given, 0 = always. */
  keepDays?: KeepDays;
  /** Default true. False makes this hub behave like a phone on the link (tests use it). */
  bridgeEnabled?: boolean;
}

export type HubTopic = ConsoleTopic;
export type { ConsoleMapState, ConsoleMessage, ConsoleState };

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
  private readonly fieldWatcher: FieldWatcher;
  public readonly files: FileStore;
  private readonly transfer: FileTransferService;
  private readonly fileWatcher: FileWatcher;
  private readonly storage: FileStorage<TimelineKey>;
  private field: { status: FieldStatus; members: FieldMember[] } = {
    status: EMPTY_FIELD_STATUS,
    members: [],
  };
  private readonly console: ConsoleData;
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
    this.fieldWatcher = new FieldWatcher({
      main: async () => {
        const res = await this.identity.getPublicState();
        if (!res.ok) throw new Error('Identity could not be read');
        const { status, teamId, rooms } = res.value;
        if (status === 'none' || teamId === null || rooms.length === 0) return null;
        return { roomId: Math.min(...rooms.map((r) => r.roomId)), teamId };
      },
      timeline: (roomId, cursor, limit) => this.chat.timeline(roomId, cursor ?? undefined, limit),
      members: async () => {
        const res = await this.chat.getMembers({ cached: true });
        return res.ok ? res.value : [];
      },
      sendText: (roomId, text) => this.chat.sendText(roomId, text),
      nowSec: () => Math.floor(Date.now() / 1000),
      randomId: () => randomBytes(4).toString('hex'),
      onStatus: (status, members) => {
        this.field = { status, members };
        this.notify('field');
      },
      online: () => !this.stopped,
      // The browser shows who is late; a laptop plans no notifications.
      onReminders: () => undefined,
      onAlarm: () => undefined,
    });
    this.files = new FileStore(join(cfg.dataDir, 'files'));
    this.transfer = new FileTransferService({ link: this.link, store: this.files });
    this.storage = new FileStorage<TimelineKey>({
      list: () => this.files.list(),
      remove: (hash) => this.files.remove(hash),
      clear: () => this.files.clear(),
      forget: (hashes) => this.transfer.forget(hashes),
      isActive: (hash) => this.transfer.isActive(hash),
      roomIds: () => this.roomIds(),
      page: async (roomId, cursor, limit) => {
        const res = await this.chat.timeline(roomId, cursor ?? undefined, limit);
        return res.ok ? { messages: res.value.messages, next: res.value.nextCursor } : null;
      },
      // Set on the command line, not in the browser.
      prefs: {
        get: async (key) => (key === KEEP_DAYS_KEY ? String(cfg.keepDays ?? '') : null),
        set: async () => false,
      },
      nowMs: () => Date.now(),
    });
    this.fileWatcher = new FileWatcher({
      roomIds: () => this.roomIds(),
      latest: async (roomId) => {
        const res = await this.chat.timeline(roomId, undefined, 30);
        return res.ok ? res.value.messages : [];
      },
      ensure: (ref, author) => this.transfer.ensure(ref, author),
      mayFetch: (claimedAt) => this.storage.mayAutoDownload(claimedAt),
    });
    this.console = new ConsoleData({
      kind: 'laptop',
      selfLabel: 'Hub',
      identity: this.identity,
      chat: this.chat,
      members: () => this.members,
      peers: () => this.engine.peerSnapshot(),
      talkers: () => this.engine.floor.list(),
      bridges: () => this.bridge.status(),
      remoteOnline: () => this.bridge.remoteOnline(),
      sosAlerts: () => this.sosAlerts,
      positions: () => this.geo.list(),
      field: { current: () => this.field, actions: this.fieldWatcher },
      files: {
        status: (hash) => this.transfer.getStatus(hash),
        stored: async (hash) => (await this.files.stat(hash)).state === 'complete',
        mayAutoDownload: (claimedAt) => this.storage.mayAutoDownload(claimedAt),
        fetch: (ref, author) => this.transfer.ensure(ref, author),
        sent: (hash, size) => this.transfer.markComplete(hash, size),
      },
      net: () => ({
        ip: this.cfg.interfaceIp,
        tcpPort: this.engine.tcpPort,
        udpPort: this.engine.udpPort,
        links: this.engine.linkStats().establishedLinks,
      }),
      pinned: () => this.pinned,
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
    this.transfer.stop();
    this.geo.stop();
    this.engine.stop();
    // Let in-flight sync / refresh work finish before the database goes away.
    await new Promise((r) => setTimeout(r, 300));
    await this.sosWatcher.refresh().catch(() => undefined);
    await this.fieldWatcher.refresh();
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

  // ---- console data (public only, shared with a phone serving the console: ADR-053) ----

  public consoleState(): Promise<ConsoleState> {
    return this.console.consoleState();
  }

  /** Display name for an 8-byte sender id (talkers, busy / floor-lost notices). */
  public nameOfShortId(shortIdHex: string): string {
    return this.console.nameOfShortId(shortIdHex);
  }

  public timeline(roomId: number, limit = 100): Promise<ConsoleMessage[] | null> {
    return this.console.timeline(roomId, limit);
  }

  public sendText(
    roomId: number,
    text: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.console.sendText(roomId, text);
  }

  public fetchFile(roomId: number, hash: string) {
    return this.console.fetchFile(roomId, hash);
  }

  /** Stores an upload and sends it to its channel. */
  public async sendFile(
    meta: string,
    bytes: Uint8Array
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const put = this.files.put(bytes);
    if (put === null) return { ok: false, error: 'File is empty or larger than 10 MB.' };
    return this.console.sendFile(meta, put);
  }

  public mapState(): Promise<ConsoleMapState> {
    return this.console.mapState();
  }

  public fieldState(): ConsoleFieldState {
    return this.console.fieldState();
  }

  public fieldAction(body: Record<string, unknown>): Promise<ConsoleFieldReply> {
    return this.console.fieldAction(body);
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
      this.transfer.start();
      watchFileStates(this.transfer, () => this.notify('chat'));
      if (this.cfg.bridgeEnabled !== false) this.bridge.start();
      this.keyDist.subscribe(() => {
        if (this.stopped) return;
        this.chat.invalidateIdentityContext();
        this.background(this.sosWatcher.refresh());
        this.background(this.refreshMembers());
        this.background(this.fieldWatcher.refresh());
        this.background(this.refreshFiles());
        this.notify('state');
      });
      this.chat.subscribeTimeline(() => {
        if (this.stopped) return;
        this.background(this.sosWatcher.refresh());
        this.background(this.refreshMembers());
        this.background(this.fieldWatcher.refresh());
        this.background(this.refreshFiles());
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
    this.background(this.fieldWatcher.refresh());
    this.background(this.refreshFiles());
    this.cfg.log(
      `hub: online as ${res.value.name ?? 'hub'} in team ${res.value.teamName ?? '?'} (${roleLabel(res.value.role)})`
    );
  }

  private async refreshFiles(): Promise<void> {
    await this.fileWatcher.refresh();
    await this.storage.cleanIfDue();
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
