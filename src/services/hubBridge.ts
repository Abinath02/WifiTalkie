/**
 * Internet bridge between sites (ADR-050, ADR-052). Shared by the laptop hub and by a phone in
 * phone hub mode.
 *
 * Two (or more) sites each have a hub on their team Wi-Fi: a laptop hub, or a phone standing in
 * for one. One hub is reachable from the internet (public IP + port forward, or a VPN such as
 * Tailscale); the other dials it with its bridge code. The link is the normal team link (TCP,
 * team-cert handshake, SecureChannel), so nothing new is trusted. On top of it the hubs say hello
 * on a hub-only channel and then:
 *
 * - pass on the team log (chat, SOS, pins, member certs): whenever this hub's log grows, it starts a
 *   delta sync on its other links (debounced). The sync carries the member certs a site has never
 *   seen, which a relayed live frame alone would not (its entries would be dropped as unknown
 *   authors). A sync that finds nothing new stores nothing, so it stops by itself.
 * - tunnel floor/voice datagrams: sealed bytes are carried unchanged, so teammates' room keys and
 *   replay windows still decide. A tunnelled packet is fed to this hub's floor engine first and
 *   forwarded only when that accepts it as fresh, which also stops loops. On the laptop hub this
 *   class does it (`floor`); on a phone the native engine does it (HubRelay.kt) and this class
 *   only reports which links are hub links (`onHubLinksChanged`).
 * - share which teammates are online on each side ("Online via bridge").
 *
 * Ordinary phones never receive the hub channel: only the dialling hub opens with hello, and the
 * other hub answers it.
 */
import { bytesToHex, hexToBytes, PacketType } from '../core/protocol';

import { LinkChannel, type LinkChannelValue, type LinkLifecycleEvent } from './link';

export const HUB_CHANNEL: LinkChannelValue = LinkChannel.HUB;
export const BRIDGE_VERSION = 1;
export const BRIDGE_REDIAL_MS = 5_000;
/** Gather a burst of new entries into one round of syncs. */
export const RESYNC_DEBOUNCE_MS = 250;
/** Floor packets are sent 3x by their author; a tunnelled one arrives once, so repeat it on the LAN. */
export const FLOOR_LAN_REPEAT = 3;
export const MAX_PRESENCE = 64;

const OP_HELLO = 0x00;
const OP_UDP = 0x01;
const OP_PRESENCE = 0x02;

export interface BridgeTarget {
  peerIdHex: string;
  host: string;
  port: number;
}

/** `<64 hex peerId>@host:port`, printed by the reachable hub. */
export function parseBridgeCode(text: string): BridgeTarget | null {
  const m = /^([0-9a-f]{64})@(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/i.exec(text.trim());
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65_535) return null;
  return { peerIdHex: m[1].toLowerCase(), host: m[2].replace(/^\[|\]$/g, ''), port };
}

export function formatBridgeCode(peerIdHex: string, host: string, port: number): string {
  return `${peerIdHex.toLowerCase()}@${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/** The part of LinkService the bridge uses. */
export interface BridgeLinkApi {
  subscribeChannel(
    channel: LinkChannelValue,
    listener: (linkId: string, body: Uint8Array, peerIdHex: string | null) => void
  ): () => void;
  subscribeLifecycle(listener: (event: LinkLifecycleEvent) => void): () => void;
  sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<{ ok: boolean }>;
  getEstablishedLinks(): { linkId: string; peerIdHex: string }[];
  connectPeer(peerIdHex: string): Promise<unknown>;
}

/** The part of LinkSyncService / ChatService the bridge uses. */
export interface BridgeSyncApi {
  /** Fires when entries were stored in the local log (from any link, or written here). */
  subscribeLogChanged(listener: () => void): () => void;
  requestSync(linkId: string): Promise<void>;
}

/** A floor/voice packet the engine accepted as fresh (source 'lan' or a link id) or sent (null). */
export interface BridgePacket {
  bytes: Uint8Array;
  type: number;
  source: string | null;
}

/** The part of the hub's VoiceEngine the bridge uses (laptop hub only). */
export interface BridgeFloorApi {
  onPacket(listener: (p: BridgePacket) => void): () => void;
  ingest(bytes: Uint8Array, source: string): void;
  relayToLan(bytes: Uint8Array, repeat: number): void;
}

export interface BridgeOptions {
  link: BridgeLinkApi;
  /** Tunnel voice here (laptop hub). Leave out when the native engine tunnels it (phone). */
  floor?: BridgeFloorApi;
  sync?: BridgeSyncApi;
  targets?: readonly BridgeTarget[];
  onChange?: () => void;
  /** Called with the current hub link ids whenever a hub link comes or goes. */
  onHubLinksChanged?: (linkIds: string[]) => void;
  log?: (msg: string) => void;
}

export interface BridgeHubStatus {
  peerIdHex: string;
  /** A configured target (this side dials it). */
  dialled: boolean;
  connected: boolean;
  /** Teammates the other hub reports online at its site. */
  remoteOnline: string[];
  udpIn: number;
  udpOut: number;
  /** Delta syncs this side started on that link because its log grew. */
  syncs: number;
}

interface HubLink {
  linkId: string;
  peerIdHex: string;
  remoteOnline: string[];
  udpIn: number;
  udpOut: number;
  syncs: number;
}

export class Bridge {
  private readonly link: BridgeLinkApi;
  private readonly floor: BridgeFloorApi | null;
  private readonly sync: BridgeSyncApi | null;
  private targets: BridgeTarget[];
  private readonly onChange: () => void;
  private readonly onHubLinksChanged: (linkIds: string[]) => void;
  private readonly log: (msg: string) => void;
  /** Established links that said hello on the hub channel, by link id. */
  private readonly hubs = new Map<string, HubLink>();
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubs: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastPresence = '';

  public constructor(opts: BridgeOptions) {
    this.link = opts.link;
    this.floor = opts.floor ?? null;
    this.sync = opts.sync ?? null;
    this.targets = [...(opts.targets ?? [])];
    this.onChange = opts.onChange ?? (() => undefined);
    this.onHubLinksChanged = opts.onHubLinksChanged ?? (() => undefined);
    this.log = opts.log ?? (() => undefined);
  }

  public start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs.push(this.link.subscribeLifecycle((e) => this.onLifecycle(e)));
    this.unsubs.push(
      this.link.subscribeChannel(HUB_CHANNEL, (id, body) => this.onHubMessage(id, body))
    );
    if (this.sync) this.unsubs.push(this.sync.subscribeLogChanged(() => this.onLogChanged()));
    if (this.floor) this.unsubs.push(this.floor.onPacket((p) => this.onPacket(p)));
    // Links to configured hubs that were already up before the bridge started.
    for (const l of this.link.getEstablishedLinks()) {
      if (this.isTarget(l.peerIdHex)) this.sendHello(l.linkId);
    }
    this.restartDialling();
  }

  public stop(): void {
    for (const u of this.unsubs.splice(0)) u();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    const had = this.hubs.size > 0;
    this.hubs.clear();
    if (had) this.onHubLinksChanged([]);
  }

  /**
   * Replaces the hubs this side dials (phone settings). Links to hubs no longer listed stay up
   * until they drop; they are just not redialled.
   */
  public setTargets(targets: readonly BridgeTarget[]): void {
    this.targets = [...targets];
    if (this.unsubs.length === 0) return; // not started
    for (const l of this.link.getEstablishedLinks()) {
      if (this.isTarget(l.peerIdHex) && !this.hubs.has(l.linkId)) this.sendHello(l.linkId);
    }
    this.restartDialling();
    this.onChange();
  }

  /** Status for the console: dialled targets first, then hubs that dialled us. */
  public status(): BridgeHubStatus[] {
    const out: BridgeHubStatus[] = [];
    const byPeer = new Map([...this.hubs.values()].map((h) => [h.peerIdHex, h]));
    for (const t of this.targets) {
      const h = byPeer.get(t.peerIdHex);
      out.push(this.row(t.peerIdHex, true, h));
      byPeer.delete(t.peerIdHex);
    }
    for (const h of byPeer.values()) out.push(this.row(h.peerIdHex, false, h));
    return out;
  }

  /** Teammates online at another site (peerIdHex), for the roster. */
  public remoteOnline(): Set<string> {
    const out = new Set<string>();
    for (const h of this.hubs.values()) for (const id of h.remoteOnline) out.add(id);
    return out;
  }

  public isHubLink(linkId: string): boolean {
    return this.hubs.has(linkId);
  }

  // ---- links ----

  private isTarget(peerIdHex: string): boolean {
    const id = peerIdHex.toLowerCase();
    return this.targets.some((t) => t.peerIdHex === id);
  }

  private restartDialling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.targets.length === 0) return;
    this.dial();
    this.timer = setInterval(() => this.dial(), BRIDGE_REDIAL_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private dial(): void {
    const up = new Set(this.link.getEstablishedLinks().map((l) => l.peerIdHex.toLowerCase()));
    for (const t of this.targets) {
      if (up.has(t.peerIdHex)) continue;
      this.link.connectPeer(t.peerIdHex).catch(() => undefined);
    }
  }

  private onLifecycle(e: LinkLifecycleEvent): void {
    if (e.type === 'established') {
      // Only the dialling side opens with hello (the other hub answers it), so phones never get
      // hub messages: older app builds count an unknown channel as a link failure.
      if (this.isTarget(e.peerIdHex)) this.sendHello(e.linkId);
      this.sendPresenceIfChanged(true);
    } else {
      const was = this.hubs.get(e.linkId);
      this.hubs.delete(e.linkId);
      if (was) {
        this.log(`bridge: hub ${was.peerIdHex.slice(0, 8)} disconnected (${e.reason})`);
        this.onHubLinksChanged([...this.hubs.keys()]);
      }
      this.sendPresenceIfChanged(!!was);
      this.onChange();
    }
  }

  private sendHello(linkId: string): void {
    void this.link.sendChannelMessage(linkId, HUB_CHANNEL, Uint8Array.of(OP_HELLO, BRIDGE_VERSION));
  }

  private onHubMessage(linkId: string, body: Uint8Array): void {
    if (body.length < 1) return;
    const op = body[0];
    if (op === OP_HELLO) {
      if (body.length < 2 || this.hubs.has(linkId)) return;
      const peer = this.link.getEstablishedLinks().find((l) => l.linkId === linkId);
      if (!peer) return;
      this.hubs.set(linkId, {
        linkId,
        peerIdHex: peer.peerIdHex.toLowerCase(),
        remoteOnline: [],
        udpIn: 0,
        udpOut: 0,
        syncs: 0,
      });
      this.log(`bridge: hub ${peer.peerIdHex.slice(0, 8)} connected`);
      if (!this.isTarget(peer.peerIdHex)) this.sendHello(linkId); // answer the dialling hub
      this.onHubLinksChanged([...this.hubs.keys()]);
      this.sendPresence(linkId, this.localOnline());
      // Catch up both ways at once: the other site may have missed what was written here.
      this.sync?.requestSync(linkId).catch(() => undefined);
      this.onChange();
      return;
    }
    const hub = this.hubs.get(linkId);
    if (!hub) return; // only hubs that said hello
    if (op === OP_UDP) {
      // On a phone the native engine takes these before they reach JS; one that slips through
      // (before the engine heard about this link) is dropped: the next packet follows 20 ms later.
      if (body.length < 2 || !this.floor) return;
      hub.udpIn += 1;
      // Accepted (fresh, authentic) packets come back through onPacket with this link as source.
      this.floor.ingest(body.slice(1), linkId);
    } else if (op === OP_PRESENCE) {
      const n = body[1] ?? 0;
      if (n > MAX_PRESENCE || body.length !== 2 + n * 32) return;
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        ids.push(bytesToHex(body.subarray(2 + i * 32, 34 + i * 32)));
      }
      hub.remoteOnline = ids;
      this.onChange();
    }
  }

  // ---- presence ----

  /** Teammates linked here directly (not other hubs). */
  private localOnline(): string[] {
    const ids = new Set<string>();
    for (const l of this.link.getEstablishedLinks()) {
      if (!this.hubs.has(l.linkId)) ids.add(l.peerIdHex.toLowerCase());
    }
    return [...ids].sort().slice(0, MAX_PRESENCE);
  }

  private sendPresenceIfChanged(force: boolean): void {
    if (this.hubs.size === 0) return;
    const ids = this.localOnline();
    const key = ids.join(',');
    if (!force && key === this.lastPresence) return;
    this.lastPresence = key;
    for (const h of this.hubs.values()) this.sendPresence(h.linkId, ids);
  }

  private sendPresence(linkId: string, ids: string[]): void {
    const body = new Uint8Array(2 + ids.length * 32);
    body[0] = OP_PRESENCE;
    body[1] = ids.length;
    ids.forEach((id, i) => body.set(hexToBytes(id), 2 + i * 32));
    void this.link.sendChannelMessage(linkId, HUB_CHANNEL, body);
  }

  // ---- relay ----

  private onLogChanged(): void {
    if (this.hubs.size === 0 || this.resyncTimer) return;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      // Phones and hubs alike: the phone at this site may lack what came from the other site,
      // and the other site may lack what a phone here just wrote. Each sync is a cheap delta.
      for (const l of this.link.getEstablishedLinks()) {
        const hub = this.hubs.get(l.linkId);
        if (hub) hub.syncs += 1;
        this.sync?.requestSync(l.linkId).catch(() => undefined);
      }
    }, RESYNC_DEBOUNCE_MS);
    (this.resyncTimer as { unref?: () => void }).unref?.();
  }

  private onPacket(p: BridgePacket): void {
    const fromHub = p.source !== null && p.source !== 'lan';
    if (fromHub) {
      this.floor?.relayToLan(p.bytes, p.type === PacketType.FLOOR ? FLOOR_LAN_REPEAT : 1);
    }
    if (this.hubs.size === 0) return;
    const body = new Uint8Array(1 + p.bytes.length);
    body[0] = OP_UDP;
    body.set(p.bytes, 1);
    for (const h of this.hubs.values()) {
      if (h.linkId === p.source) continue;
      h.udpOut += 1;
      void this.link.sendChannelMessage(h.linkId, HUB_CHANNEL, body);
    }
  }

  private row(peerIdHex: string, dialled: boolean, h: HubLink | undefined): BridgeHubStatus {
    return {
      peerIdHex,
      dialled,
      connected: !!h,
      remoteOnline: h ? [...h.remoteOnline] : [],
      udpIn: h?.udpIn ?? 0,
      udpOut: h?.udpOut ?? 0,
      syncs: h?.syncs ?? 0,
    };
  }
}
