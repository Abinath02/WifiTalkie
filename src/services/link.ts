import { hashSha256, utf8ToBytes, type RandomSource } from '../core/crypto';
import { MemberDirectory } from '../core/directory';
import {
  MemberRole,
  decodeRevocation,
  type Clock,
  type HandshakeCredentials,
  type IdentityService,
  type MemberRoleValue,
} from '../core/identity';
import { createLogger, type Logger } from '../core/logger';
import { bytesToHex, hexToBytes } from '../core/protocol';
import { Handshake } from '../core/session';
import { systemClock } from './clock';
import {
  closeEngineLink,
  connectEngineLink,
  sendEngineHandshakeFrame,
  sendEngineMessage,
  setEngineLocalIdentity,
  setEnginePeerAuthenticated,
  setEngineRoomKey,
  setEngineSessionKeys,
  type CloseLinkParams,
  type ConnectLinkParams,
  type EngineConnectLinkResult,
  type EngineEventPayload,
  type EngineLinkRole,
  type EngineNetActionResult,
  type EnginePeerSnapshot,
  type SendHandshakeFrameParams,
  type SendMessageParams,
  type SetLocalIdentityParams,
  type SetPeerAuthenticatedParams,
  type SetRoomKeyParams,
  type SetSessionKeysParams,
} from './engine';
import { identityService as defaultIdentityService } from './identity';
import { expoRandomSource } from './random';

export const LINK_MAX_CONCURRENT_HANDSHAKES = 2;
export const LINK_MAX_PENDING_HANDSHAKES = 8;
export const LINK_HANDSHAKE_DEADLINE_SEC = 10;
export const LINK_BACKOFF_BASE_MS = 5_000;
export const LINK_BACKOFF_MAX_MS = 300_000; // 5 minutes
/** Native app-message cap: 65,536 B SecureChannel message minus the 1 B native inner tag. */
export const LINK_NATIVE_MAX_MESSAGE_BYTES = 65_535;

/**
 * First byte of every JS app message on a link selects its channel (ADR-026).
 * DEV = hello/test payloads, SYNC = SyncSession frames, LIVE = live-pushed ENTRIES frames,
 * CTRL = small control ops (ping/pong, acks, resync request, fire-at-T).
 */
export const LinkChannel = {
  DEV: 0x01,
  SYNC: 0x02,
  LIVE: 0x03,
  CTRL: 0x04,
  /** Root-signed KeyGrants relayed between teammates (ADR-036). */
  KEYS: 0x05,
  /** Content-addressed file chunks (ADR-044). */
  FILES: 0x06,
  /** Live positions of teammates who share location (ADR-046). */
  GEO: 0x07,
  /** Hub-to-hub internet bridge (ADR-050). Only hubs use it; phones have no listener. */
  HUB: 0x10,
} as const;
export type LinkChannelValue = (typeof LinkChannel)[keyof typeof LinkChannel];

/** Largest body one channel message can carry (native cap minus the 1 B channel tag). */
export const LINK_MAX_MESSAGE_BYTES = LINK_NATIVE_MAX_MESSAGE_BYTES - 1; // 65,534

/** Max UI state emit rate for message-counter-only changes. */
export const LINK_STATE_COALESCE_MS = 250;

/** Size of the DEV test batch's big payload (kept at 4 KiB so old device checks stay comparable). */
export const LINK_TEST_BIG_PAYLOAD_BYTES = 4_096;

export type LinkLifecycleEvent =
  | { type: 'established'; linkId: string; peerIdHex: string; role: EngineLinkRole }
  | { type: 'closed'; linkId: string; peerIdHex: string | null; reason: string };

export type LinkChannelListener = (
  linkId: string,
  body: Uint8Array,
  peerIdHex: string | null
) => void;

function isLinkChannel(tag: number): tag is LinkChannelValue {
  return (
    tag === LinkChannel.DEV ||
    tag === LinkChannel.SYNC ||
    tag === LinkChannel.LIVE ||
    tag === LinkChannel.CTRL ||
    tag === LinkChannel.KEYS ||
    tag === LinkChannel.FILES ||
    tag === LinkChannel.GEO ||
    tag === LinkChannel.HUB
  );
}

export function roleToFloorPriority(role: MemberRoleValue): number {
  switch (role) {
    case MemberRole.ADMIN:
      return 2;
    case MemberRole.SUPERVISOR:
      return 1;
    case MemberRole.MEMBER:
    default:
      return 0;
  }
}

export function roleLabel(role: MemberRoleValue | null): string {
  switch (role) {
    case MemberRole.ADMIN:
      return 'admin';
    case MemberRole.SUPERVISOR:
      return 'supervisor';
    case MemberRole.MEMBER:
      return 'member';
    default:
      return 'none';
  }
}

/**
 * Unsigned byte-by-byte comparison of two 64-char lowercase hex peerIds.
 * Returns < 0 if a < b (a is initiator), > 0 if a > b, 0 if equal.
 */
export function comparePeerIdsUnsigned(aHex: string, bHex: string): number {
  const a = aHex.toLowerCase();
  const b = bHex.toLowerCase();
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 2) {
    const ba = Number.parseInt(a.slice(i, i + 2), 16);
    const bb = Number.parseInt(b.slice(i, i + 2), 16);
    if (ba !== bb) {
      return ba - bb;
    }
  }
  return a.length - b.length;
}

export interface LinkNativeBridge {
  setLocalIdentity(params: SetLocalIdentityParams): Promise<EngineNetActionResult>;
  setRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult>;
  connectLink(params: ConnectLinkParams): Promise<EngineConnectLinkResult>;
  sendHandshakeFrame(params: SendHandshakeFrameParams): Promise<EngineNetActionResult>;
  setSessionKeys(params: SetSessionKeysParams): Promise<EngineNetActionResult>;
  sendMessage(params: SendMessageParams): Promise<EngineNetActionResult>;
  closeLink(params: CloseLinkParams): Promise<{ ok: true }>;
  setPeerAuthenticated(params: SetPeerAuthenticatedParams): Promise<EngineNetActionResult>;
}

const defaultNativeBridge: LinkNativeBridge = {
  setLocalIdentity: setEngineLocalIdentity,
  setRoomKey: setEngineRoomKey,
  connectLink: connectEngineLink,
  sendHandshakeFrame: sendEngineHandshakeFrame,
  setSessionKeys: setEngineSessionKeys,
  sendMessage: sendEngineMessage,
  closeLink: closeEngineLink,
  setPeerAuthenticated: setEnginePeerAuthenticated,
};

export interface PublicLinkInfo {
  linkId: string;
  peerIdHex: string | null;
  shortPeerIdHex: string | null;
  role: EngineLinkRole;
  state: 'CONNECTING' | 'HANDSHAKE' | 'ESTABLISHED';
  sinceMs: number;
  connectToEstablishedMs: number | null;
  handshakeCpuMs: number | null;
  txMessages: number;
  rxMessages: number;
  lastRxByteLen: number | null;
}

export interface PublicLinkServiceState {
  identitySynced: boolean;
  teamIdHex: string | null;
  teamName: string | null;
  teamFingerprint: string | null;
  role: MemberRoleValue | null;
  localPeerIdHex: string | null;
  localShortIdHex: string | null;
  defaultPriority: number;
  roomKeyFingerprintHex: string | null;
  syncedRoomCount: number;
  links: PublicLinkInfo[];
  totalTxMessages: number;
  totalRxMessages: number;
  lastConnectToEstablishedMs: number | null;
  lastHandshakeCpuMs: number | null;
  failedHandshakes: number;
  lastFailureReason: string | null;
}

export interface LinkServiceDeps {
  identityService: IdentityService;
  bridge: LinkNativeBridge;
  rng: RandomSource;
  clock: Clock;
  nowMs?: () => number;
  logger?: Logger;
  maxConcurrentHandshakes?: number;
  maxPendingHandshakes?: number;
  scheduleRetry?: (fn: () => void, delayMs: number) => () => void;
}

interface ActiveHandshakeEntry {
  linkId: string;
  role: EngineLinkRole;
  claimedPeerIdHex: string | null;
  handshake: Handshake;
  startedMs: number;
  cpuMs: number;
  completed: boolean;
}

interface QueuedHandshakeTask {
  linkId: string;
  role: EngineLinkRole;
  claimedPeerIdHex: string | null;
  queuedFrames: Uint8Array[];
  createdMs: number;
}

interface PeerBackoffEntry {
  failures: number;
  nextAllowedMs: number;
  lastIpPort: string;
}

function createEmptyPublicState(): PublicLinkServiceState {
  return {
    identitySynced: false,
    teamIdHex: null,
    teamName: null,
    teamFingerprint: null,
    role: null,
    localPeerIdHex: null,
    localShortIdHex: null,
    defaultPriority: 0,
    roomKeyFingerprintHex: null,
    syncedRoomCount: 0,
    links: [],
    totalTxMessages: 0,
    totalRxMessages: 0,
    lastConnectToEstablishedMs: null,
    lastHandshakeCpuMs: null,
    failedHandshakes: 0,
    lastFailureReason: null,
  };
}

function defaultScheduleRetry(fn: () => void, delayMs: number): () => void {
  const handle = setTimeout(fn, delayMs);
  return () => clearTimeout(handle);
}

/**
 * Orchestrates real team identity/room-key sync into native and manages SIGMA handshakes,
 * initiator selection, concurrency caps (max 2), exponential backoff (5s..5m), and message
 * exchange over native TCP links.
 *
 * Secret hygiene: private signing keys, room keys, and derived session keys NEVER enter
 * public state, Zustand stores, events, or log lines.
 */
export class LinkService {
  private readonly identityService: IdentityService;
  private readonly bridge: LinkNativeBridge;
  private readonly rng: RandomSource;
  private readonly clock: Clock;
  private readonly nowMsFn: () => number;
  private readonly logger: Logger;
  private readonly maxConcurrentHandshakes: number;
  private readonly maxPendingHandshakes: number;
  private readonly scheduleRetryFn: (fn: () => void, delayMs: number) => () => void;

  // Private secret material (NEVER exposed to UI/Zustand/logs; scrubbed on clearCredentials).
  private credentials: HandshakeCredentials | null = null;
  private directory: MemberDirectory | null = null;
  /** Revocation records pushed by LinkSync (public bytes), re-applied to every new directory. */
  private readonly knownRevocations = new Map<string, Uint8Array>();

  private publicState: PublicLinkServiceState = createEmptyPublicState();
  private readonly stateListeners = new Set<(state: PublicLinkServiceState) => void>();
  private readonly messageListeners = new Set<(linkId: string, payload: Uint8Array) => void>();
  private readonly channelListeners = new Map<LinkChannelValue, Set<LinkChannelListener>>();
  private readonly lifecycleListeners = new Set<(event: LinkLifecycleEvent) => void>();
  private readonly announcedEstablished = new Set<string>();
  private cancelCoalescedEmit: (() => void) | null = null;

  private readonly links = new Map<string, PublicLinkInfo>();
  private readonly activeHandshakes = new Map<string, ActiveHandshakeEntry>();
  private readonly pendingHandshakes: QueuedHandshakeTask[] = [];
  private readonly knownPeers = new Map<string, EnginePeerSnapshot>();
  private readonly peerBackoff = new Map<string, PeerBackoffEntry>();
  private readonly retryTimers = new Map<string, () => void>();
  private readonly outboundConnectingPeers = new Set<string>();
  private readonly connectStartedAtByLink = new Map<string, number>();

  public constructor(deps: LinkServiceDeps) {
    this.identityService = deps.identityService;
    this.bridge = deps.bridge;
    this.rng = deps.rng;
    this.clock = deps.clock;
    this.nowMsFn = deps.nowMs ?? (() => this.clock.nowSec() * 1000);
    this.logger = deps.logger ?? createLogger('services/link');
    this.maxConcurrentHandshakes = deps.maxConcurrentHandshakes ?? LINK_MAX_CONCURRENT_HANDSHAKES;
    this.maxPendingHandshakes = deps.maxPendingHandshakes ?? LINK_MAX_PENDING_HANDSHAKES;
    this.scheduleRetryFn = deps.scheduleRetry ?? defaultScheduleRetry;
  }

  public getPublicState(): PublicLinkServiceState {
    return {
      ...this.publicState,
      links: Array.from(this.links.values()).map((l) => ({ ...l })),
    };
  }

  public getDirectory(): MemberDirectory | null {
    return this.directory;
  }

  /**
   * ADR-035: applies team revocations (verified against the team root by the directory) so
   * revoked peers fail the handshake, are not auto-connected, and lose any open link now.
   * Resolves the number of links closed.
   */
  public async applyRevocations(revocations: readonly Uint8Array[]): Promise<number> {
    const revokedHex = new Set<string>();
    for (const bytes of revocations) {
      const decoded = decodeRevocation(bytes);
      if (!decoded.ok) {
        continue;
      }
      const hex = bytesToHex(decoded.record.revokedPeerId);
      if (this.directory !== null) {
        const res = this.directory.addRevocation(bytes);
        if (!res.ok) {
          continue;
        }
      }
      this.knownRevocations.set(hex, bytes.slice());
      revokedHex.add(hex);
    }
    let closed = 0;
    for (const [linkId, link] of this.links) {
      if (link.peerIdHex !== null && revokedHex.has(link.peerIdHex)) {
        closed += 1;
        this.logger.info('Closing link to revoked peer', {
          shortPeerIdHex: link.peerIdHex.slice(0, 16),
        });
        await this.bridge.closeLink({ linkId, reason: 'PEER_REVOKED' });
      }
    }
    for (const hex of revokedHex) {
      this.cancelRetryTimer(hex);
    }
    return closed;
  }

  private isPeerRevoked(peerIdHex: string): boolean {
    return this.knownRevocations.has(peerIdHex);
  }

  /** Cert bytes the handshake verified for `peerIdHex` (public data), or null if unknown. */
  public getPeerCertBytes(peerIdHex: string): Uint8Array | null {
    if (this.directory === null || !/^[0-9a-fA-F]+$/.test(peerIdHex)) {
      return null;
    }
    try {
      return this.directory.getCertBytes(hexToBytes(peerIdHex));
    } catch {
      return null;
    }
  }

  public subscribeState(listener: (state: PublicLinkServiceState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.getPublicState());
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** Subscribes to DEV-channel messages (hello / test batch). The channel tag is stripped. */
  public subscribeMessages(listener: (linkId: string, payload: Uint8Array) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  /** Subscribes to one app channel (SYNC / LIVE / CTRL). The channel tag is stripped. */
  public subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void {
    let set = this.channelListeners.get(channel);
    if (!set) {
      set = new Set();
      this.channelListeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /** Subscribes to links becoming ESTABLISHED (keys installed + peer known) and closing. */
  public subscribeLifecycle(listener: (event: LinkLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
    };
  }

  public getEstablishedLinks(): { linkId: string; peerIdHex: string; role: EngineLinkRole }[] {
    const out: { linkId: string; peerIdHex: string; role: EngineLinkRole }[] = [];
    for (const l of this.links.values()) {
      if (l.state === 'ESTABLISHED' && l.peerIdHex) {
        out.push({ linkId: l.linkId, peerIdHex: l.peerIdHex, role: l.role });
      }
    }
    return out;
  }

  /**
   * Sends one tagged app message (`channel` byte + body, body <= 65,534 B) on an ESTABLISHED link.
   */
  public async sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult> {
    if (body.byteLength > LINK_MAX_MESSAGE_BYTES) {
      return { ok: false, reason: 'MESSAGE_TOO_LARGE' };
    }
    const framed = new Uint8Array(1 + body.byteLength);
    framed[0] = channel;
    framed.set(body, 1);
    const res = await this.bridge.sendMessage({
      linkId,
      messageHex: bytesToHex(framed),
    });
    if (res.ok) {
      const link = this.links.get(linkId);
      if (link) {
        link.txMessages += 1;
      }
      this.publicState = {
        ...this.publicState,
        totalTxMessages: this.publicState.totalTxMessages + 1,
      };
      this.emitStateCoalesced();
    }
    return res;
  }

  private emitLifecycle(event: LinkLifecycleEvent): void {
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /** Announces ESTABLISHED exactly once per link, after both keys and peerId are known. */
  private maybeAnnounceEstablished(linkId: string): void {
    const link = this.links.get(linkId);
    if (
      !link ||
      link.state !== 'ESTABLISHED' ||
      !link.peerIdHex ||
      this.announcedEstablished.has(linkId)
    ) {
      return;
    }
    this.announcedEstablished.add(linkId);
    this.emitLifecycle({
      type: 'established',
      linkId,
      peerIdHex: link.peerIdHex,
      role: link.role,
    });
  }

  /**
   * Loads real team identity + all room keys/epochs from IdentityService and pushes them
   * to the native engine (setLocalIdentity + setRoomKey). Computes only a 4-byte SHA-256
   * fingerprint for UI display. Never logs or stores secrets in public state.
   */
  public async syncIdentityToEngine(pushRoomKeys = true): Promise<EngineNetActionResult> {
    const pubRes = await this.identityService.getPublicState();
    if (!pubRes.ok) {
      return { ok: false, reason: pubRes.error.code };
    }
    const pub = pubRes.value;
    if (pub.status === 'none' || !pub.teamId || !pub.devicePeerId || !pub.deviceShortId) {
      this.clearCredentials();
      return { ok: false, reason: 'NO_TEAM_IDENTITY' };
    }

    const credRes = await this.identityService.getHandshakeCredentials();
    if (!credRes.ok || credRes.value === null) {
      this.clearCredentials();
      return { ok: false, reason: credRes.ok ? 'NO_CREDENTIALS' : credRes.error.code };
    }

    const creds = credRes.value;
    const priority = roleToFloorPriority(creds.role);

    // Zeroize any previous private key before replacing
    this.scrubCredentialsOnly();
    this.credentials = creds;

    // Build or preserve MemberDirectory for this team root
    const dir = new MemberDirectory(creds.rootPub, { logger: this.logger });
    dir.loadTrusted([creds.ownCertBytes], []);
    for (const [hex, rev] of Array.from(this.knownRevocations)) {
      if (!dir.addRevocation(rev).ok) {
        this.knownRevocations.delete(hex); // stored before a directory existed; failed to verify
      }
    }
    this.directory = dir;

    const idRes = await this.bridge.setLocalIdentity({
      peerIdHex: pub.devicePeerId,
      shortIdHex: pub.deviceShortId,
      teamIdHex: pub.teamId,
      defaultPriority: priority,
    });
    if (!idRes.ok) {
      return idRes;
    }

    let roomKeyFingerprintHex: string | null = null;
    let syncedRooms = 0;

    if (pushRoomKeys) {
      const pushed = await this.pushRoomKeys(pub.rooms);
      roomKeyFingerprintHex = pushed.roomKeyFingerprintHex;
      syncedRooms = pushed.syncedRooms;
    } else {
      // Compute public fingerprint without pushing to stopped native engine
      const keyRes = await this.identityService.getRoomKey(1);
      if (keyRes.ok && keyRes.value !== null) {
        try {
          roomKeyFingerprintHex = bytesToHex(hashSha256(keyRes.value.key).slice(0, 4));
        } finally {
          keyRes.value.key.fill(0);
        }
      }
    }

    this.publicState = {
      ...this.publicState,
      identitySynced: true,
      teamIdHex: pub.teamId,
      teamName: pub.teamName,
      teamFingerprint: pub.fingerprint,
      role: creds.role,
      localPeerIdHex: pub.devicePeerId,
      localShortIdHex: pub.deviceShortId,
      defaultPriority: priority,
      roomKeyFingerprintHex,
      syncedRoomCount: syncedRooms,
    };
    this.emitState();
    this.logger.info('Synced team identity to native engine', {
      fingerprint: pub.fingerprint,
      role: creds.role,
      priority,
      roomKeyFingerprintHex,
      syncedRooms,
    });
    return { ok: true };
  }

  /**
   * Pushes every held epoch of every room key to the native engine (oldest first, so the
   * current epoch ends up current). Used after a key rotation or an accepted grant (ADR-036).
   */
  public async refreshRoomKeys(): Promise<EngineNetActionResult> {
    if (!this.publicState.identitySynced) {
      return { ok: false, reason: 'IDENTITY_NOT_SYNCED' };
    }
    const pubRes = await this.identityService.getPublicState();
    if (!pubRes.ok) {
      return { ok: false, reason: pubRes.error.code };
    }
    const pushed = await this.pushRoomKeys(pubRes.value.rooms);
    this.publicState = {
      ...this.publicState,
      roomKeyFingerprintHex: pushed.roomKeyFingerprintHex ?? this.publicState.roomKeyFingerprintHex,
      syncedRoomCount: pushed.syncedRooms,
    };
    this.emitState();
    this.logger.info('Pushed room keys to native engine', {
      roomKeyFingerprintHex: this.publicState.roomKeyFingerprintHex,
      syncedRooms: pushed.syncedRooms,
    });
    return { ok: true };
  }

  private async pushRoomKeys(
    rooms: readonly { roomId: number; epoch: number }[]
  ): Promise<{ roomKeyFingerprintHex: string | null; syncedRooms: number }> {
    let roomKeyFingerprintHex: string | null = null;
    let syncedRooms = 0;
    for (const room of rooms) {
      const epochsRes = await this.identityService.listRoomEpochs(room.roomId);
      if (!epochsRes.ok) {
        continue;
      }
      // Push oldest epoch first so current epoch ends up as active current in native RoomKeyring
      const epochsOldestFirst = [...epochsRes.value].reverse();
      for (const ep of epochsOldestFirst) {
        const keyRes = await this.identityService.getRoomKey(room.roomId, ep);
        if (!keyRes.ok || keyRes.value === null) {
          continue;
        }
        const keyBytes = keyRes.value.key;
        try {
          if (room.roomId === 1 && ep === room.epoch) {
            roomKeyFingerprintHex = bytesToHex(hashSha256(keyBytes).slice(0, 4));
          }
          const setRes = await this.bridge.setRoomKey({
            roomId: room.roomId,
            keyEpoch: ep,
            keyHex: bytesToHex(keyBytes),
          });
          if (setRes.ok) {
            syncedRooms += 1;
          }
        } finally {
          keyBytes.fill(0);
        }
      }
    }
    return { roomKeyFingerprintHex, syncedRooms };
  }

  public clearCredentials(): void {
    this.scrubCredentialsOnly();
    this.directory = null;
    this.resetRuntimeLinks();
    this.knownPeers.clear();
    this.peerBackoff.clear();
    this.publicState = createEmptyPublicState();
    this.emitState();
  }

  public resetRuntimeLinks(): void {
    const announced = Array.from(this.announcedEstablished);
    this.announcedEstablished.clear();
    for (const linkId of announced) {
      const peer = this.links.get(linkId)?.peerIdHex ?? null;
      this.emitLifecycle({ type: 'closed', linkId, peerIdHex: peer, reason: 'RESET' });
    }
    this.links.clear();
    this.activeHandshakes.clear();
    this.pendingHandshakes.length = 0;
    this.outboundConnectingPeers.clear();
    this.connectStartedAtByLink.clear();
    for (const cancel of this.retryTimers.values()) {
      cancel();
    }
    this.retryTimers.clear();
    this.emitState();
  }

  /**
   * Feeds every native onEngineEvent into LinkService.
   */
  public handleEngineEvent(event: EngineEventPayload): void {
    switch (event.type) {
      case 'state':
        if (event.state === 'STOPPED') {
          this.resetRuntimeLinks();
        }
        break;
      case 'peers':
        this.handlePeersUpdated(event.peers);
        break;
      case 'linkOpened':
        this.handleLinkOpened(event.linkId, event.role, event.claimedPeerIdHex ?? null);
        break;
      case 'linkHandshakeFrame':
        void this.handleLinkHandshakeFrame(event.linkId, event.frameHex);
        break;
      case 'linkEstablished':
        this.handleLinkEstablished(event.linkId, event.peerIdHex ?? null);
        break;
      case 'linkMessage':
        this.handleLinkMessage(event.linkId, event.messageHex);
        break;
      case 'linkClosed':
        this.handleLinkClosed(event.linkId, event.reason);
        break;
      case 'networkChanged':
        this.handleNetworkChanged(event.available);
        break;
      default:
        break;
    }
  }

  public handleNetworkChanged(available: boolean): void {
    // Network state changed: clear all per-peer backoff and pending retry timers.
    this.peerBackoff.clear();
    for (const cancel of this.retryTimers.values()) {
      cancel();
    }
    this.retryTimers.clear();
    if (!available) {
      return;
    }
    const localId = this.publicState.localPeerIdHex;
    if (!localId || !this.credentials) {
      return;
    }
    for (const peerId of this.knownPeers.keys()) {
      if (comparePeerIdsUnsigned(localId, peerId) < 0) {
        void this.maybeAutoConnectPeer(peerId);
      }
    }
  }

  public handlePeersUpdated(peers: readonly EnginePeerSnapshot[]): void {
    const incomingIds = new Set<string>();
    for (const peer of peers) {
      const id = peer.peerIdHex.toLowerCase();
      incomingIds.add(id);
      const ipPort = `${peer.ip}:${peer.tcpPort}`;
      const prevPeer = this.knownPeers.get(id);
      const existingBackoff = this.peerBackoff.get(id);
      const appeared = !prevPeer;
      const addrChanged =
        (prevPeer !== undefined &&
          (prevPeer.ip !== peer.ip || prevPeer.tcpPort !== peer.tcpPort)) ||
        (existingBackoff !== undefined && existingBackoff.lastIpPort !== ipPort);
      if (appeared || addrChanged) {
        // Peer appeared or its address changed -> reset backoff and try at once.
        this.peerBackoff.delete(id);
        this.cancelRetryTimer(id);
      }
      this.knownPeers.set(id, peer);
    }
    for (const existingId of Array.from(this.knownPeers.keys())) {
      if (!incomingIds.has(existingId)) {
        this.knownPeers.delete(existingId);
        this.cancelRetryTimer(existingId);
      }
    }

    // Auto-initiate to peers where our full 32-byte peerId is strictly lower (unsigned)
    const localId = this.publicState.localPeerIdHex;
    if (!localId || !this.credentials) {
      return;
    }
    for (const peer of peers) {
      const peerId = peer.peerIdHex.toLowerCase();
      if (comparePeerIdsUnsigned(localId, peerId) < 0) {
        void this.maybeAutoConnectPeer(peerId);
      }
    }
  }

  public async connectPeer(peerIdHex: string): Promise<EngineConnectLinkResult> {
    const normalized = peerIdHex.toLowerCase();
    if (!this.credentials) {
      return { ok: false, reason: 'IDENTITY_NOT_SYNCED' };
    }
    if (this.hasActiveLinkToPeer(normalized) || this.outboundConnectingPeers.has(normalized)) {
      return { ok: false, reason: 'ALREADY_CONNECTED' };
    }
    this.outboundConnectingPeers.add(normalized);
    const startMs = this.nowMsFn();
    try {
      const res = await this.bridge.connectLink({ peerIdHex: normalized });
      if (!res.ok) {
        if (res.reason === 'PEER_NOT_FOUND') {
          // No address known yet: do NOT increase backoff; wait for peer appearance/network change.
          this.publicState = {
            ...this.publicState,
            lastFailureReason: res.reason,
          };
          this.emitState();
        } else {
          this.recordPeerFailure(normalized, res.reason);
        }
        return res;
      }
      this.connectStartedAtByLink.set(res.linkId, startMs);
      this.links.set(res.linkId, {
        linkId: res.linkId,
        peerIdHex: normalized,
        shortPeerIdHex: normalized.slice(0, 16),
        role: 'initiator',
        state: 'CONNECTING',
        sinceMs: startMs,
        connectToEstablishedMs: null,
        handshakeCpuMs: null,
        txMessages: 0,
        rxMessages: 0,
        lastRxByteLen: null,
      });
      this.emitState();
      return res;
    } finally {
      this.outboundConnectingPeers.delete(normalized);
    }
  }

  public async disconnectLink(linkId: string): Promise<void> {
    await this.bridge.closeLink({ linkId, reason: 'USER_DISCONNECT' });
  }

  /** Sends a DEV-channel binary message (hello / test payloads). */
  public async sendBinaryMessage(
    linkId: string,
    payload: Uint8Array
  ): Promise<EngineNetActionResult> {
    return this.sendChannelMessage(linkId, LinkChannel.DEV, payload);
  }

  public async sendTextMessage(linkId: string, text: string): Promise<EngineNetActionResult> {
    return this.sendBinaryMessage(linkId, utf8ToBytes(text));
  }

  public async sendHello(linkId: string): Promise<EngineNetActionResult> {
    return this.sendTextMessage(linkId, 'hello');
  }

  /**
   * Sends `helloCount` hello messages plus one 4,096-byte payload (for Check 4).
   */
  public async sendTestBatch(
    linkId: string,
    helloCount = 100
  ): Promise<{ ok: boolean; sent: number; failedAt?: number; reason?: string }> {
    let sent = 0;
    for (let i = 0; i < helloCount; i += 1) {
      const res = await this.sendTextMessage(linkId, `hello-${i}`);
      if (!res.ok) {
        return { ok: false, sent, failedAt: i, reason: res.reason };
      }
      sent += 1;
    }
    const bigPayload = new Uint8Array(LINK_TEST_BIG_PAYLOAD_BYTES);
    for (let i = 0; i < bigPayload.byteLength; i += 1) {
      bigPayload[i] = i & 0xff;
    }
    const bigRes = await this.sendBinaryMessage(linkId, bigPayload);
    if (!bigRes.ok) {
      return { ok: false, sent, failedAt: helloCount, reason: bigRes.reason };
    }
    sent += 1;
    return { ok: true, sent };
  }

  public getBackoffState(peerIdHex: string): { failures: number; nextAllowedMs: number } | null {
    const entry = this.peerBackoff.get(peerIdHex.toLowerCase());
    if (!entry) {
      return null;
    }
    return { failures: entry.failures, nextAllowedMs: entry.nextAllowedMs };
  }

  private async maybeAutoConnectPeer(peerIdHex: string): Promise<void> {
    if (!this.credentials || !this.knownPeers.has(peerIdHex) || this.isPeerRevoked(peerIdHex)) {
      return;
    }
    if (this.hasActiveLinkToPeer(peerIdHex) || this.outboundConnectingPeers.has(peerIdHex)) {
      return;
    }
    const now = this.nowMsFn();
    const backoff = this.peerBackoff.get(peerIdHex);
    if (backoff && now < backoff.nextAllowedMs) {
      this.ensureRetryScheduled(peerIdHex, backoff.nextAllowedMs - now);
      return;
    }
    await this.connectPeer(peerIdHex);
  }

  private hasActiveLinkToPeer(peerIdHex: string): boolean {
    for (const link of this.links.values()) {
      if (link.peerIdHex === peerIdHex) {
        return true;
      }
    }
    return false;
  }

  private handleLinkOpened(
    linkId: string,
    role: EngineLinkRole,
    claimedPeerIdHex: string | null
  ): void {
    const now = this.nowMsFn();
    const normalizedPeer = claimedPeerIdHex ? claimedPeerIdHex.toLowerCase() : null;
    const existing = this.links.get(linkId);
    if (existing) {
      existing.state = 'HANDSHAKE';
      existing.role = role;
      if (normalizedPeer) {
        existing.peerIdHex = normalizedPeer;
        existing.shortPeerIdHex = normalizedPeer.slice(0, 16);
      }
    } else {
      this.connectStartedAtByLink.set(linkId, now);
      this.links.set(linkId, {
        linkId,
        peerIdHex: normalizedPeer,
        shortPeerIdHex: normalizedPeer ? normalizedPeer.slice(0, 16) : null,
        role,
        state: 'HANDSHAKE',
        sinceMs: now,
        connectToEstablishedMs: null,
        handshakeCpuMs: null,
        txMessages: 0,
        rxMessages: 0,
        lastRxByteLen: null,
      });
    }
    this.emitState();

    if (!this.credentials || !this.directory) {
      void this.bridge.closeLink({ linkId, reason: 'IDENTITY_NOT_SYNCED' });
      return;
    }

    if (role === 'initiator') {
      this.enqueueOrStartHandshake({
        linkId,
        role: 'initiator',
        claimedPeerIdHex: normalizedPeer,
        queuedFrames: [],
        createdMs: now,
      });
    }
  }

  private async handleLinkHandshakeFrame(linkId: string, frameHex: string): Promise<void> {
    let frameBytes: Uint8Array;
    try {
      frameBytes = hexToBytes(frameHex);
    } catch {
      await this.abortAndCloseLink(linkId, 'BAD_FRAME_HEX');
      return;
    }

    const active = this.activeHandshakes.get(linkId);
    if (active) {
      await this.feedHandshakeFrame(active, frameBytes);
      return;
    }

    const pending = this.pendingHandshakes.find((p) => p.linkId === linkId);
    if (pending) {
      pending.queuedFrames.push(frameBytes);
      return;
    }

    const link = this.links.get(linkId);
    if (!link || link.state !== 'HANDSHAKE') {
      return;
    }
    if (!this.credentials || !this.directory) {
      await this.bridge.closeLink({ linkId, reason: 'IDENTITY_NOT_SYNCED' });
      return;
    }

    // Inbound responder handshake triggered by incoming HS1
    this.enqueueOrStartHandshake({
      linkId,
      role: link.role,
      claimedPeerIdHex: link.peerIdHex,
      queuedFrames: [frameBytes],
      createdMs: this.nowMsFn(),
    });
  }

  private enqueueOrStartHandshake(task: QueuedHandshakeTask): void {
    if (this.activeHandshakes.size < this.maxConcurrentHandshakes) {
      void this.startHandshakeTask(task);
      return;
    }
    if (this.pendingHandshakes.length >= this.maxPendingHandshakes) {
      this.publicState = {
        ...this.publicState,
        failedHandshakes: this.publicState.failedHandshakes + 1,
        lastFailureReason: 'JS_HANDSHAKE_QUEUE_FULL',
      };
      this.emitState();
      void this.bridge.closeLink({ linkId: task.linkId, reason: 'JS_HANDSHAKE_QUEUE_FULL' });
      return;
    }
    this.pendingHandshakes.push(task);
  }

  private async startHandshakeTask(task: QueuedHandshakeTask): Promise<void> {
    if (!this.links.has(task.linkId) || !this.credentials || !this.directory) {
      return;
    }
    const deadlineSec = Math.floor(this.clock.nowSec()) + LINK_HANDSHAKE_DEADLINE_SEC;
    let expectedPeerIdBytes: Uint8Array | undefined;
    if (task.role === 'initiator' && task.claimedPeerIdHex) {
      try {
        expectedPeerIdBytes = hexToBytes(task.claimedPeerIdHex);
      } catch {
        await this.abortAndCloseLink(task.linkId, 'INVALID_EXPECTED_PEER');
        return;
      }
    }

    const hs = new Handshake({
      role: task.role,
      ownSigningPrivateKey: this.credentials.signingPrivateKey,
      ownCertBytes: this.credentials.ownCertBytes,
      directory: this.directory,
      rng: this.rng,
      clock: this.clock,
      deadlineSec,
      expectedPeerId: expectedPeerIdBytes,
      logger: this.logger,
    });

    const entry: ActiveHandshakeEntry = {
      linkId: task.linkId,
      role: task.role,
      claimedPeerIdHex: task.claimedPeerIdHex,
      handshake: hs,
      startedMs: this.nowMsFn(),
      cpuMs: 0,
      completed: false,
    };
    this.activeHandshakes.set(task.linkId, entry);

    if (task.role === 'initiator') {
      const t0 = this.nowMsFn();
      const step = hs.start();
      entry.cpuMs += Math.max(0, this.nowMsFn() - t0);
      if (hs.phase === 'ABORTED') {
        await this.abortAndCloseLink(task.linkId, hs.abortReason ?? 'HANDSHAKE_ABORTED');
        return;
      }
      for (const outFrame of step.out) {
        const sendRes = await this.bridge.sendHandshakeFrame({
          linkId: task.linkId,
          frameHex: bytesToHex(outFrame),
        });
        if (!sendRes.ok) {
          await this.abortAndCloseLink(task.linkId, sendRes.reason);
          return;
        }
      }
    }

    for (const queued of task.queuedFrames) {
      if (!this.activeHandshakes.has(task.linkId)) {
        return;
      }
      await this.feedHandshakeFrame(entry, queued);
    }
  }

  private async feedHandshakeFrame(
    entry: ActiveHandshakeEntry,
    frameBytes: Uint8Array
  ): Promise<void> {
    if (entry.completed) {
      return;
    }
    const t0 = this.nowMsFn();
    const step = entry.handshake.receive(frameBytes);
    entry.cpuMs += Math.max(0, this.nowMsFn() - t0);

    for (const outFrame of step.out) {
      const sendRes = await this.bridge.sendHandshakeFrame({
        linkId: entry.linkId,
        frameHex: bytesToHex(outFrame),
      });
      if (!sendRes.ok) {
        await this.abortAndCloseLink(entry.linkId, sendRes.reason);
        return;
      }
    }

    if (entry.handshake.phase === 'ABORTED') {
      await this.abortAndCloseLink(
        entry.linkId,
        entry.handshake.abortReason ?? 'HANDSHAKE_ABORTED'
      );
      return;
    }

    if (step.done) {
      entry.completed = true;
      const keys = entry.handshake.keys;
      const peerCert = entry.handshake.peerCert;
      if (keys === null || peerCert === null) {
        await this.abortAndCloseLink(entry.linkId, 'HANDSHAKE_MISSING_KEYS');
        return;
      }

      const peerIdHex = bytesToHex(peerCert.peerId);
      const sendKey = entry.role === 'initiator' ? keys.kI2R : keys.kR2I;
      const recvKey = entry.role === 'initiator' ? keys.kR2I : keys.kI2R;

      let keyInstallRes: EngineNetActionResult;
      try {
        keyInstallRes = await this.bridge.setSessionKeys({
          linkId: entry.linkId,
          role: entry.role,
          sendKeyHex: bytesToHex(sendKey),
          recvKeyHex: bytesToHex(recvKey),
          peerIdHex,
        });
      } finally {
        keys.kI2R.fill(0);
        keys.kR2I.fill(0);
      }

      this.activeHandshakes.delete(entry.linkId);
      this.pumpHandshakeQueue();

      if (!keyInstallRes.ok) {
        if (keyInstallRes.reason !== 'DUPLICATE_LINK') {
          this.recordPeerFailure(peerIdHex, keyInstallRes.reason);
        }
        return;
      }

      const link = this.links.get(entry.linkId);
      const startMs = this.connectStartedAtByLink.get(entry.linkId) ?? entry.startedMs;
      const elapsedMs = Math.max(0, this.nowMsFn() - startMs);
      if (link) {
        link.peerIdHex = peerIdHex;
        link.shortPeerIdHex = peerIdHex.slice(0, 16);
        link.handshakeCpuMs = entry.cpuMs;
        link.connectToEstablishedMs = elapsedMs;
      }
      this.publicState = {
        ...this.publicState,
        lastHandshakeCpuMs: entry.cpuMs,
        lastConnectToEstablishedMs: elapsedMs,
      };
      this.peerBackoff.delete(peerIdHex);
      this.cancelRetryTimer(peerIdHex);
      await this.bridge.setPeerAuthenticated({ peerIdHex, authenticated: true });
      this.emitState();
      this.maybeAnnounceEstablished(entry.linkId);
    }
  }

  private async abortAndCloseLink(linkId: string, reason: string): Promise<void> {
    const active = this.activeHandshakes.get(linkId);
    const link = this.links.get(linkId);
    const peerId = active?.claimedPeerIdHex ?? link?.peerIdHex ?? null;

    this.activeHandshakes.delete(linkId);
    this.removePendingHandshake(linkId);
    if (peerId) {
      this.recordPeerFailure(peerId, reason);
    } else {
      this.publicState = {
        ...this.publicState,
        failedHandshakes: this.publicState.failedHandshakes + 1,
        lastFailureReason: reason,
      };
      this.emitState();
    }
    await this.bridge.closeLink({ linkId, reason });
    this.pumpHandshakeQueue();
  }

  private handleLinkEstablished(linkId: string, peerIdHex: string | null): void {
    const link = this.links.get(linkId);
    if (!link) {
      return;
    }
    link.state = 'ESTABLISHED';
    if (peerIdHex) {
      const normalized = peerIdHex.toLowerCase();
      link.peerIdHex = normalized;
      link.shortPeerIdHex = normalized.slice(0, 16);
      this.peerBackoff.delete(normalized);
      this.cancelRetryTimer(normalized);
    }
    const startMs = this.connectStartedAtByLink.get(linkId);
    if (startMs !== undefined && link.connectToEstablishedMs === null) {
      const elapsed = Math.max(0, this.nowMsFn() - startMs);
      link.connectToEstablishedMs = elapsed;
      this.publicState = {
        ...this.publicState,
        lastConnectToEstablishedMs: elapsed,
      };
    }
    this.emitState();
    this.maybeAnnounceEstablished(linkId);
  }

  private handleLinkMessage(linkId: string, messageHex: string): void {
    let payload: Uint8Array;
    try {
      payload = messageHex.length === 0 ? new Uint8Array(0) : hexToBytes(messageHex);
    } catch {
      return;
    }
    const link = this.links.get(linkId);
    // Only authenticated, ESTABLISHED links may deliver app messages; tag byte selects channel.
    if (!link || link.state !== 'ESTABLISHED' || payload.byteLength < 1) {
      return;
    }
    const tag = payload[0];
    if (!isLinkChannel(tag)) {
      this.publicState = {
        ...this.publicState,
        lastFailureReason: 'UNKNOWN_LINK_CHANNEL',
      };
      this.emitState();
      return;
    }
    const body = payload.subarray(1);
    link.rxMessages += 1;
    link.lastRxByteLen = body.byteLength;
    this.publicState = {
      ...this.publicState,
      totalRxMessages: this.publicState.totalRxMessages + 1,
    };
    this.emitStateCoalesced();
    if (tag === LinkChannel.DEV) {
      for (const listener of this.messageListeners) {
        try {
          listener(linkId, body);
        } catch {
          // Isolate subscriber errors
        }
      }
      return;
    }
    const listeners = this.channelListeners.get(tag);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(linkId, body, link.peerIdHex);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private handleLinkClosed(linkId: string, reason: string): void {
    const link = this.links.get(linkId);
    const active = this.activeHandshakes.get(linkId);
    const peerId = link?.peerIdHex ?? active?.claimedPeerIdHex ?? null;
    const wasEstablished = link?.state === 'ESTABLISHED';
    const wasAnnounced = this.announcedEstablished.delete(linkId);

    this.links.delete(linkId);
    this.activeHandshakes.delete(linkId);
    this.removePendingHandshake(linkId);
    this.connectStartedAtByLink.delete(linkId);
    this.pumpHandshakeQueue();

    if (
      peerId &&
      reason !== 'USER_DISCONNECT' &&
      reason !== 'STOPPED' &&
      reason !== 'DUPLICATE_LINK' &&
      // Native replaced this link with a newer one for the same peer (ADR-027): not a failure.
      reason !== 'REPLACED_BY_NEWER_LINK'
    ) {
      if (!wasEstablished) {
        this.recordPeerFailure(peerId, reason);
      } else {
        // Previously established link closed remotely -> clear backoff and retry after 1 s
        // (subsequent failures fall back to normal exponential backoff 5 s -> 300 s).
        this.peerBackoff.delete(peerId);
        const localId = this.publicState.localPeerIdHex;
        if (localId && comparePeerIdsUnsigned(localId, peerId) < 0 && this.knownPeers.has(peerId)) {
          this.ensureRetryScheduled(peerId, 1_000);
        }
      }
    }
    this.emitState();
    if (wasAnnounced) {
      this.emitLifecycle({ type: 'closed', linkId, peerIdHex: peerId, reason });
    }
  }

  private recordPeerFailure(peerIdHex: string, reason: string): void {
    if (reason === 'PEER_NOT_FOUND') {
      return;
    }
    const peer = this.knownPeers.get(peerIdHex);
    const ipPort = peer ? `${peer.ip}:${peer.tcpPort}` : '';
    const prev = this.peerBackoff.get(peerIdHex);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = Math.min(LINK_BACKOFF_MAX_MS, LINK_BACKOFF_BASE_MS * Math.pow(2, failures - 1));
    const nextAllowedMs = this.nowMsFn() + delayMs;
    this.peerBackoff.set(peerIdHex, {
      failures,
      nextAllowedMs,
      lastIpPort: ipPort,
    });
    this.publicState = {
      ...this.publicState,
      failedHandshakes: this.publicState.failedHandshakes + 1,
      lastFailureReason: reason,
    };
    this.emitState();

    const localId = this.publicState.localPeerIdHex;
    if (
      localId &&
      comparePeerIdsUnsigned(localId, peerIdHex) < 0 &&
      this.knownPeers.has(peerIdHex)
    ) {
      this.ensureRetryScheduled(peerIdHex, delayMs);
    }
  }

  private ensureRetryScheduled(peerIdHex: string, delayMs: number): void {
    this.cancelRetryTimer(peerIdHex);
    const cancel = this.scheduleRetryFn(
      () => {
        this.retryTimers.delete(peerIdHex);
        void this.maybeAutoConnectPeer(peerIdHex);
      },
      Math.max(0, delayMs)
    );
    this.retryTimers.set(peerIdHex, cancel);
  }

  private cancelRetryTimer(peerIdHex: string): void {
    const cancel = this.retryTimers.get(peerIdHex);
    if (cancel) {
      cancel();
      this.retryTimers.delete(peerIdHex);
    }
  }

  private removePendingHandshake(linkId: string): void {
    const idx = this.pendingHandshakes.findIndex((t) => t.linkId === linkId);
    if (idx >= 0) {
      this.pendingHandshakes.splice(idx, 1);
    }
  }

  private pumpHandshakeQueue(): void {
    while (
      this.activeHandshakes.size < this.maxConcurrentHandshakes &&
      this.pendingHandshakes.length > 0
    ) {
      const next = this.pendingHandshakes.shift();
      if (next && this.links.has(next.linkId)) {
        void this.startHandshakeTask(next);
      }
    }
  }

  private scrubCredentialsOnly(): void {
    if (this.credentials !== null) {
      this.credentials.signingPrivateKey.fill(0);
      this.credentials = null;
    }
  }

  /**
   * Message counters change at link speed; re-rendering the UI per message blocks the JS thread
   * (measured ~750 ms ping RTT on the A21s dev build). Counter-only changes emit at most every
   * LINK_STATE_COALESCE_MS; any structural emitState() flushes immediately.
   */
  private emitStateCoalesced(): void {
    if (this.cancelCoalescedEmit !== null) {
      return;
    }
    this.cancelCoalescedEmit = this.scheduleRetryFn(() => {
      this.cancelCoalescedEmit = null;
      this.emitState();
    }, LINK_STATE_COALESCE_MS);
  }

  private emitState(): void {
    if (this.cancelCoalescedEmit !== null) {
      this.cancelCoalescedEmit();
      this.cancelCoalescedEmit = null;
    }
    const snap = this.getPublicState();
    for (const listener of this.stateListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}

export const linkService = new LinkService({
  identityService: defaultIdentityService,
  bridge: defaultNativeBridge,
  rng: expoRandomSource,
  clock: systemClock,
  nowMs: () => Date.now(),
});
