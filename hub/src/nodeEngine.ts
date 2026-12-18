/**
 * The hub's stand-in for the Android WtEngine native module: the part LinkService needs
 * (LinkNativeBridge + engine events) on top of mDNS discovery, TCP links and the UDP floor/voice
 * engine.
 */
import { bytesToHex, hexToBytes, type FloorPriorityValue } from '../../src/core/protocol';
import type {
  CloseLinkParams,
  ConnectLinkParams,
  EngineConnectLinkResult,
  EngineEventPayload,
  EngineNetActionResult,
  EnginePeerSnapshot,
  SendHandshakeFrameParams,
  SendMessageParams,
  SetLocalIdentityParams,
  SetPeerAuthenticatedParams,
  SetRoomKeyParams,
  SetSessionKeysParams,
} from '../../src/services/engine';
import type { LinkNativeBridge } from '../../src/services/link';

import { computeTeamTagHex, encodeDiscoveryTxt } from './net/discovery';
import { VoiceEngine, type FloorSeqStore } from './net/voiceEngine';
import { LinkManager, type LinkEvent } from './net/linkManager';
import { MdnsService, openMdnsSocket, type MdnsPeer, type MdnsTransport } from './net/mdns';

export interface NodeEngineOptions {
  interfaceIp: string;
  tcpPort: number;
  udpPort: number;
  instanceSuffix: string; // 6 hex chars
  log: (msg: string) => void;
  /** Tests inject an in-memory mDNS bus. */
  mdnsTransport?: MdnsTransport;
  floorSeqStore?: FloorSeqStore;
}

interface LocalIdentity {
  peerIdHex: string;
  teamIdHex: string;
  teamTagHex: string;
}

export class NodeEngine implements LinkNativeBridge {
  public readonly floor: VoiceEngine;
  private readonly opts: NodeEngineOptions;
  private readonly links: LinkManager;
  private mdns: MdnsService | null = null;
  private identity: LocalIdentity | null = null;
  private readonly roomKeys = new Map<
    string,
    { roomId: number; keyEpoch: number; key: Uint8Array }
  >();
  private discovered: MdnsPeer[] = [];
  private readonly staticPeers = new Map<string, { host: string; port: number }>();
  private readonly authenticated = new Set<string>();
  private readonly listeners = new Set<(e: EngineEventPayload) => void>();
  private running = false;
  private boundUdpPort = 0;

  public constructor(opts: NodeEngineOptions) {
    this.opts = opts;
    this.floor = new VoiceEngine({ floorSeqStore: opts.floorSeqStore });
    // Like the phones: floor and voice go to every discovered teammate with a known address.
    this.floor.setTargets(() =>
      this.peerSnapshot()
        .filter((p) => p.ip !== '' && p.udpPort > 0)
        .map((p) => ({ ip: p.ip, port: p.udpPort }))
    );
    this.links = new LinkManager({ onEvent: (e) => this.onLinkEvent(e), log: opts.log });
  }

  public addListener(listener: (e: EngineEventPayload) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public get tcpPort(): number {
    return this.links.port;
  }

  public get udpPort(): number {
    return this.boundUdpPort;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    await this.links.start(this.opts.tcpPort);
    this.boundUdpPort = await this.floor.start(this.opts.udpPort);
    const transport = this.opts.mdnsTransport ?? (await openMdnsSocket(this.opts.interfaceIp));
    this.mdns = new MdnsService({ transport, log: this.opts.log });
    this.mdns.onPeers((peers) => {
      this.discovered = peers;
      this.emitPeers();
    });
    this.running = true;
    this.emit({ type: 'state', state: 'RUNNING', tsMs: Date.now() });
    this.mdns.startBrowsing();
    this.advertiseIfReady();
  }

  public stop(): void {
    if (!this.running) return;
    this.running = false;
    this.mdns?.stop();
    this.mdns = null;
    this.links.stop();
    this.floor.stop();
    this.emit({ type: 'state', state: 'STOPPED', tsMs: Date.now() });
  }

  /** Discovered team peers with link state, like the native PeerTable snapshot. */
  public peerSnapshot(): EnginePeerSnapshot[] {
    const tag = this.identity?.teamTagHex;
    const self = this.identity?.peerIdHex;
    const linked = this.links.establishedPeers();
    const out: EnginePeerSnapshot[] = [];
    const now = Date.now();
    for (const p of this.discovered) {
      if (!tag || p.record.teamTagHex !== tag || p.record.peerIdHex === self) continue;
      out.push({
        peerIdHex: p.record.peerIdHex,
        shortIdHex: p.record.peerIdHex.slice(0, 16),
        ip: p.ip,
        udpPort: p.record.udpPort,
        tcpPort: p.record.tcpPort,
        authenticated: this.authenticated.has(p.record.peerIdHex),
        nsdPresent: true,
        linkOpen: linked.has(p.record.peerIdHex),
        shortIdCollision: false,
        lastSeenMs: now,
      });
    }
    // Remote hubs from --bridge: dialled by host name / IP; never UDP (voice goes over the link).
    for (const [id, addr] of this.staticPeers) {
      if (!tag || out.some((p) => p.peerIdHex === id)) continue;
      out.push({
        peerIdHex: id,
        shortIdHex: id.slice(0, 16),
        ip: addr.host,
        udpPort: 0,
        tcpPort: addr.port,
        authenticated: this.authenticated.has(id),
        nsdPresent: false,
        linkOpen: linked.has(id),
        shortIdCollision: false,
        lastSeenMs: now,
      });
    }
    // Linked peers that mDNS no longer lists (e.g. they dialled us) still count as present.
    for (const id of linked) {
      if (out.some((p) => p.peerIdHex === id)) continue;
      out.push({
        peerIdHex: id,
        shortIdHex: id.slice(0, 16),
        ip: '',
        udpPort: 0,
        tcpPort: 0,
        authenticated: true,
        nsdPresent: false,
        linkOpen: true,
        shortIdCollision: false,
        lastSeenMs: now,
      });
    }
    return out;
  }

  /** A teammate reachable at a fixed address (another hub over the internet, ADR-050). */
  public addStaticPeer(peerIdHex: string, host: string, port: number): void {
    this.staticPeers.set(peerIdHex.toLowerCase(), { host, port });
    if (this.running) this.emitPeers();
  }

  public linkStats(): { activeLinks: number; handshakeLinks: number; establishedLinks: number } {
    return this.links.stats();
  }

  // ---- LinkNativeBridge ----

  public async setLocalIdentity(params: SetLocalIdentityParams): Promise<EngineNetActionResult> {
    let teamTagHex: string;
    try {
      teamTagHex = computeTeamTagHex(params.teamIdHex);
    } catch {
      return { ok: false, reason: 'INVALID_TEAM_ID' };
    }
    const changed =
      this.identity?.peerIdHex !== params.peerIdHex || this.identity?.teamTagHex !== teamTagHex;
    this.identity = {
      peerIdHex: params.peerIdHex.toLowerCase(),
      teamIdHex: params.teamIdHex,
      teamTagHex,
    };
    this.floor.setLocal(
      (params.shortIdHex ?? params.peerIdHex.slice(0, 16)).toLowerCase(),
      Math.min(Math.max(Math.trunc(params.defaultPriority ?? 0), 0), 3) as FloorPriorityValue
    );
    if (changed) this.advertiseIfReady();
    this.emitPeers();
    return { ok: true };
  }

  public async setRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult> {
    let key: Uint8Array;
    try {
      key = hexToBytes(params.keyHex);
    } catch {
      return { ok: false, reason: 'INVALID_KEY' };
    }
    if (key.length !== 32) return { ok: false, reason: 'INVALID_KEY' };
    this.roomKeys.set(`${params.roomId}/${params.keyEpoch}`, {
      roomId: params.roomId,
      keyEpoch: params.keyEpoch,
      key,
    });
    this.floor.setKeys([...this.roomKeys.values()]);
    return { ok: true };
  }

  public async connectLink(params: ConnectLinkParams): Promise<EngineConnectLinkResult> {
    const id = params.peerIdHex.toLowerCase();
    const peer = this.peerSnapshot().find((p) => p.peerIdHex === id && p.ip !== '');
    if (!peer) return { ok: false, reason: 'PEER_NOT_FOUND' };
    return this.links.connect(peer.ip, peer.tcpPort, id);
  }

  public async sendHandshakeFrame(
    params: SendHandshakeFrameParams
  ): Promise<EngineNetActionResult> {
    try {
      return this.links.sendHandshakeFrame(params.linkId, hexToBytes(params.frameHex));
    } catch {
      return { ok: false, reason: 'INVALID_FRAME' };
    }
  }

  public async setSessionKeys(params: SetSessionKeysParams): Promise<EngineNetActionResult> {
    let send: Uint8Array;
    let recv: Uint8Array;
    try {
      send = hexToBytes(params.sendKeyHex);
      recv = hexToBytes(params.recvKeyHex);
    } catch {
      return { ok: false, reason: 'INVALID_KEYS' };
    }
    try {
      return this.links.setSessionKeys(params.linkId, params.role, send, recv, params.peerIdHex);
    } finally {
      send.fill(0);
      recv.fill(0);
    }
  }

  public async sendMessage(params: SendMessageParams): Promise<EngineNetActionResult> {
    try {
      return this.links.sendMessage(params.linkId, hexToBytes(params.messageHex));
    } catch {
      return { ok: false, reason: 'INVALID_MESSAGE' };
    }
  }

  public async closeLink(params: CloseLinkParams): Promise<{ ok: true }> {
    this.links.closeLink(params.linkId, params.reason ?? 'CLOSED');
    return { ok: true };
  }

  public async setPeerAuthenticated(
    params: SetPeerAuthenticatedParams
  ): Promise<EngineNetActionResult> {
    const id = params.peerIdHex.toLowerCase();
    if (params.authenticated) this.authenticated.add(id);
    else this.authenticated.delete(id);
    this.emitPeers();
    return { ok: true };
  }

  // ---- internals ----

  private advertiseIfReady(): void {
    if (!this.running || !this.mdns || !this.identity) return;
    this.mdns.unadvertise();
    const instance = `wt-hub-${this.opts.instanceSuffix}`;
    this.mdns.advertise({
      instance,
      host: instance,
      ip: this.opts.interfaceIp,
      port: this.links.port,
      txt: encodeDiscoveryTxt({
        peerIdHex: this.identity.peerIdHex,
        udpPort: this.boundUdpPort,
        tcpPort: this.links.port,
        teamTagHex: this.identity.teamTagHex,
      }),
    });
  }

  private onLinkEvent(e: LinkEvent): void {
    const tsMs = Date.now();
    switch (e.type) {
      case 'linkOpened':
        this.emit({
          type: 'linkOpened',
          linkId: e.linkId,
          role: e.role,
          claimedPeerIdHex: e.claimedPeerIdHex,
          tsMs,
        });
        break;
      case 'linkHandshakeFrame':
        this.emit({
          type: 'linkHandshakeFrame',
          linkId: e.linkId,
          frameHex: bytesToHex(e.frame),
          tsMs,
        });
        break;
      case 'linkEstablished':
        this.emit({
          type: 'linkEstablished',
          linkId: e.linkId,
          peerIdHex: e.peerIdHex ?? undefined,
          tsMs,
        });
        this.emitPeers();
        break;
      case 'linkMessage':
        this.emit({
          type: 'linkMessage',
          linkId: e.linkId,
          messageHex: bytesToHex(e.message),
          tsMs,
        });
        break;
      case 'linkClosed':
        this.emit({ type: 'linkClosed', linkId: e.linkId, reason: e.reason, tsMs });
        if (e.wasEstablished) this.emitPeers();
        break;
    }
  }

  private emitPeers(): void {
    this.emit({ type: 'peers', peers: this.peerSnapshot(), tsMs: Date.now() });
  }

  private emit(e: EngineEventPayload): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.opts.log(
          `engine: listener failed ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
}
