import type { RandomSource } from '../../core/crypto';
import {
  IDENTITY_STORAGE_KEYS,
  IdentityService,
  MemberRole,
  issueRevocation,
  teamRootFromSeed,
  type Clock,
  type SecretStore,
} from '../../core/identity';
import { addLogSink } from '../../core/logger';
import { bytesToHex, hexToBytes } from '../../core/protocol';
import { SecureChannel } from '../../core/session';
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
} from '../engine';
import {
  LINK_BACKOFF_BASE_MS,
  LinkService,
  comparePeerIdsUnsigned,
  roleToFloorPriority,
  type LinkNativeBridge,
} from '../link';

class InMemorySecretStore implements SecretStore {
  public readonly map = new Map<string, Uint8Array>();

  public async get(key: string): Promise<Uint8Array | null> {
    const val = this.map.get(key);
    return val ? val.slice() : null;
  }

  public async set(key: string, value: Uint8Array): Promise<void> {
    this.map.set(key, value.slice());
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

function createDeterministicRng(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xff;
      }
      return out;
    },
  };
}

interface FakeLinkEndpoint {
  nodeId: string;
  linkId: string;
  role: 'initiator' | 'responder';
  peerNodeId: string;
  peerLinkId: string;
  claimedPeerIdHex?: string;
  authenticatedPeerIdHex?: string;
  established: boolean;
  closed: boolean;
  channel: SecureChannel | null;
}

/**
 * In-memory fake of the native WtEngine link bridge wiring multiple LinkService nodes
 * with asynchronous delivery, real SecureChannel encryption after setSessionKeys, and
 * native duplicate-link enforcement.
 */
class FakeNativeNetwork {
  private readonly nodes = new Map<
    string,
    {
      service: LinkService | null;
      localPeerIdHex: string | null;
      localPriority: number;
      roomKeys: Map<string, string>;
      authenticatedPeers: Set<string>;
      links: Map<string, FakeLinkEndpoint>;
    }
  >();

  public readonly recordedEvents: EngineEventPayload[] = [];
  public readonly recordedBridgeCalls: string[] = [];
  private nextLinkSeq = 1;
  private readonly pendingDeliveries: (() => void)[] = [];

  public registerNode(nodeId: string): LinkNativeBridge {
    this.nodes.set(nodeId, {
      service: null,
      localPeerIdHex: null,
      localPriority: 0,
      roomKeys: new Map(),
      authenticatedPeers: new Set(),
      links: new Map(),
    });

    const node = this.nodes.get(nodeId)!;
    const net = this;

    return {
      async setLocalIdentity(params: SetLocalIdentityParams): Promise<EngineNetActionResult> {
        node.localPeerIdHex = params.peerIdHex.toLowerCase();
        node.localPriority = params.defaultPriority;
        net.recordedBridgeCalls.push(`setLocalIdentity:${nodeId}:prio=${params.defaultPriority}`);
        return { ok: true };
      },

      async setRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult> {
        node.roomKeys.set(`${params.roomId}:${params.keyEpoch}`, params.keyHex);
        net.recordedBridgeCalls.push(
          `setRoomKey:${nodeId}:r=${params.roomId}:e=${params.keyEpoch}`
        );
        return { ok: true };
      },

      async connectLink(params: ConnectLinkParams): Promise<EngineConnectLinkResult> {
        const targetPeer = params.peerIdHex.toLowerCase();
        const remoteEntry = net.findNodeByPeerId(targetPeer);
        if (!remoteEntry) {
          return { ok: false, reason: 'PEER_NOT_FOUND' };
        }
        const [remoteNodeId, remoteNode] = remoteEntry;
        const initLinkId = `tcp-${net.nextLinkSeq++}`;
        const respLinkId = `tcp-${net.nextLinkSeq++}`;

        const initEp: FakeLinkEndpoint = {
          nodeId,
          linkId: initLinkId,
          role: 'initiator',
          peerNodeId: remoteNodeId,
          peerLinkId: respLinkId,
          claimedPeerIdHex: targetPeer,
          established: false,
          closed: false,
          channel: null,
        };
        const respEp: FakeLinkEndpoint = {
          nodeId: remoteNodeId,
          linkId: respLinkId,
          role: 'responder',
          peerNodeId: nodeId,
          peerLinkId: initLinkId,
          established: false,
          closed: false,
          channel: null,
        };
        node.links.set(initLinkId, initEp);
        remoteNode.links.set(respLinkId, respEp);

        net.enqueue(() => {
          if (!respEp.closed) {
            net.emitTo(remoteNodeId, {
              type: 'linkOpened',
              linkId: respLinkId,
              role: 'responder',
              tsMs: Date.now(),
            });
          }
          if (!initEp.closed) {
            net.emitTo(nodeId, {
              type: 'linkOpened',
              linkId: initLinkId,
              role: 'initiator',
              claimedPeerIdHex: targetPeer,
              tsMs: Date.now(),
            });
          }
        });

        return { ok: true, linkId: initLinkId };
      },

      async sendHandshakeFrame(params: SendHandshakeFrameParams): Promise<EngineNetActionResult> {
        const ep = node.links.get(params.linkId);
        if (!ep || ep.closed || ep.established) {
          return { ok: false, reason: 'INVALID_PHASE' };
        }
        const remoteNode = net.nodes.get(ep.peerNodeId);
        const remoteEp = remoteNode?.links.get(ep.peerLinkId);
        if (!remoteEp || remoteEp.closed) {
          return { ok: false, reason: 'LINK_CLOSED' };
        }
        net.enqueue(() => {
          if (!remoteEp.closed) {
            net.emitTo(ep.peerNodeId, {
              type: 'linkHandshakeFrame',
              linkId: remoteEp.linkId,
              frameHex: params.frameHex,
              tsMs: Date.now(),
            });
          }
        });
        return { ok: true };
      },

      async setSessionKeys(params: SetSessionKeysParams): Promise<EngineNetActionResult> {
        const ep = node.links.get(params.linkId);
        if (!ep || ep.closed || ep.established) {
          return { ok: false, reason: 'INVALID_PHASE' };
        }
        const resolvedPeer = (params.peerIdHex ?? ep.claimedPeerIdHex)?.toLowerCase();
        if (resolvedPeer) {
          for (const other of node.links.values()) {
            if (
              other.linkId !== ep.linkId &&
              other.established &&
              !other.closed &&
              other.authenticatedPeerIdHex === resolvedPeer
            ) {
              // Native newest-wins (ADR-027): close the older link, keep establishing this one.
              net.closePair(nodeId, other.linkId, 'REPLACED_BY_NEWER_LINK');
              break;
            }
          }
        }
        const sendKey = hexToBytes(params.sendKeyHex);
        const recvKey = hexToBytes(params.recvKeyHex);
        ep.channel = new SecureChannel({ sendKey, recvKey });
        sendKey.fill(0);
        recvKey.fill(0);
        ep.established = true;
        ep.authenticatedPeerIdHex = resolvedPeer;
        net.enqueue(() => {
          if (!ep.closed) {
            net.emitTo(nodeId, {
              type: 'linkEstablished',
              linkId: ep.linkId,
              peerIdHex: resolvedPeer,
              tsMs: Date.now(),
            });
          }
        });
        return { ok: true };
      },

      async sendMessage(params: SendMessageParams): Promise<EngineNetActionResult> {
        const ep = node.links.get(params.linkId);
        if (!ep || ep.closed || !ep.established || !ep.channel) {
          return { ok: false, reason: 'INVALID_PHASE' };
        }
        const msgBytes =
          params.messageHex.length === 0 ? new Uint8Array(0) : hexToBytes(params.messageHex);
        // Mirrors TcpLinkManager.MAX_APP_MESSAGE_BYTES (65,536 channel max - 1 B native tag).
        if (msgBytes.byteLength > 65_535) {
          return { ok: false, reason: 'MESSAGE_TOO_LARGE' };
        }
        const sealed = ep.channel.seal(msgBytes);
        if (!sealed.ok) {
          return { ok: false, reason: sealed.reason };
        }
        const remoteNode = net.nodes.get(ep.peerNodeId);
        const remoteEp = remoteNode?.links.get(ep.peerLinkId);
        if (!remoteEp || remoteEp.closed) {
          return { ok: false, reason: 'LINK_CLOSED' };
        }
        const frames = sealed.frames;
        net.enqueue(() => {
          if (remoteEp.closed || !remoteEp.channel) {
            return;
          }
          for (const f of frames) {
            const opened = remoteEp.channel.open(f);
            if (!opened.ok) {
              net.closePair(ep.peerNodeId, remoteEp.linkId, 'RECORD_FATAL');
              return;
            }
            if (opened.message !== null) {
              net.emitTo(ep.peerNodeId, {
                type: 'linkMessage',
                linkId: remoteEp.linkId,
                messageHex: bytesToHex(opened.message),
                tsMs: Date.now(),
              });
            }
          }
        });
        return { ok: true };
      },

      async closeLink(params: CloseLinkParams): Promise<{ ok: true }> {
        net.closePair(nodeId, params.linkId, params.reason ?? 'CLOSED');
        return { ok: true };
      },

      async setPeerAuthenticated(
        params: SetPeerAuthenticatedParams
      ): Promise<EngineNetActionResult> {
        const id = params.peerIdHex.toLowerCase();
        if (params.authenticated) {
          node.authenticatedPeers.add(id);
        } else {
          node.authenticatedPeers.delete(id);
        }
        net.recordedBridgeCalls.push(
          `setPeerAuthenticated:${nodeId}:${id.slice(0, 8)}=${params.authenticated}`
        );
        return { ok: true };
      },
    };
  }

  public bindService(nodeId: string, service: LinkService): void {
    this.nodes.get(nodeId)!.service = service;
  }

  public getNode(nodeId: string) {
    return this.nodes.get(nodeId)!;
  }

  public emitTo(nodeId: string, event: EngineEventPayload): void {
    this.recordedEvents.push(event);
    this.nodes.get(nodeId)?.service?.handleEngineEvent(event);
  }

  public closePair(nodeId: string, linkId: string, reason: string): void {
    const node = this.nodes.get(nodeId);
    const ep = node?.links.get(linkId);
    if (!ep || ep.closed) {
      return;
    }
    ep.closed = true;
    ep.channel?.close();
    node?.links.delete(linkId);
    this.enqueue(() => {
      this.emitTo(nodeId, {
        type: 'linkClosed',
        linkId,
        reason,
        tsMs: Date.now(),
      });
    });

    const remoteNode = this.nodes.get(ep.peerNodeId);
    const remoteEp = remoteNode?.links.get(ep.peerLinkId);
    if (remoteEp && !remoteEp.closed) {
      remoteEp.closed = true;
      remoteEp.channel?.close();
      remoteNode?.links.delete(remoteEp.linkId);
      this.enqueue(() => {
        this.emitTo(ep.peerNodeId, {
          type: 'linkClosed',
          linkId: remoteEp.linkId,
          reason:
            reason === 'DUPLICATE_LINK' || reason === 'REPLACED_BY_NEWER_LINK' ? 'EOF' : reason,
          tsMs: Date.now(),
        });
      });
    }
  }

  private findNodeByPeerId(peerIdHex: string) {
    for (const entry of this.nodes.entries()) {
      if (entry[1].localPeerIdHex === peerIdHex) {
        return entry;
      }
    }
    return null;
  }

  private enqueue(fn: () => void): void {
    this.pendingDeliveries.push(fn);
  }

  public async flush(maxRounds = 100): Promise<void> {
    for (let r = 0; r < maxRounds; r += 1) {
      await Promise.resolve();
      await Promise.resolve();
      if (this.pendingDeliveries.length === 0) {
        await Promise.resolve();
        if (this.pendingDeliveries.length === 0) {
          break;
        }
      }
      const batch = this.pendingDeliveries.splice(0, this.pendingDeliveries.length);
      for (const task of batch) {
        task();
      }
    }
  }
}

function makePeerSnapshot(peerIdHex: string, ip: string): EnginePeerSnapshot {
  return {
    peerIdHex,
    shortIdHex: peerIdHex.slice(0, 16),
    ip,
    udpPort: 50005,
    tcpPort: 50015,
    authenticated: false,
    nsdPresent: true,
    linkOpen: false,
    shortIdCollision: false,
    lastSeenMs: 1_000,
  };
}

async function setupProvisionedPair(clock: Clock, seedA: number, seedB: number) {
  const storeA = new InMemorySecretStore();
  const storeB = new InMemorySecretStore();
  const idA = new IdentityService({ store: storeA, rng: createDeterministicRng(seedA), clock });
  const idB = new IdentityService({ store: storeB, rng: createDeterministicRng(seedB), clock });

  const team = await idA.createTeam('Alpha Team', 'Admin-A');
  if (!team.ok) {
    throw new Error('createTeam failed');
  }
  expect(idB.parseInvite(team.value.inviteText).ok).toBe(true);
  expect((await idB.confirmInvite()).ok).toBe(true);
  const req = await idB.createJoinRequest('Member-B');
  if (!req.ok) {
    throw new Error('createJoinRequest failed');
  }
  const welcome = await idA.issueWelcome(req.value.requestText, MemberRole.MEMBER);
  if (!welcome.ok) {
    throw new Error('issueWelcome failed');
  }
  expect((await idB.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

  return { storeA, storeB, idA, idB, team: team.value };
}

describe('LinkService', () => {
  it('maps roles to floor priorities and compares 32-byte peerIds unsigned', () => {
    expect(roleToFloorPriority(MemberRole.MEMBER)).toBe(0);
    expect(roleToFloorPriority(MemberRole.SUPERVISOR)).toBe(1);
    expect(roleToFloorPriority(MemberRole.ADMIN)).toBe(2);

    const low = '7f' + 'ff'.repeat(31);
    const high = '80' + '00'.repeat(31);
    expect(comparePeerIdsUnsigned(low, high)).toBeLessThan(0);
    expect(comparePeerIdsUnsigned(high, low)).toBeGreaterThan(0);
    expect(comparePeerIdsUnsigned(low, low)).toBe(0);
  });

  it('runs real SIGMA handshake over fake native bridge, exchanges 100 messages each way, and leaks zero key bytes', async () => {
    const loggedStrings: string[] = [];
    const unsubscribeLogs = addLogSink((entry) => {
      loggedStrings.push(JSON.stringify(entry));
    });

    try {
      const nowMs = 1_700_000_000_000;
      const clock: Clock = { nowSec: () => Math.floor(nowMs / 1000) };
      const { storeA, storeB, idA, idB } = await setupProvisionedPair(clock, 0x1001, 0x1002);

      const net = new FakeNativeNetwork();
      const bridgeA = net.registerNode('A');
      const bridgeB = net.registerNode('B');

      const linkA = new LinkService({
        identityService: idA,
        bridge: bridgeA,
        rng: createDeterministicRng(0x2001),
        clock,
        nowMs: () => nowMs,
      });
      const linkB = new LinkService({
        identityService: idB,
        bridge: bridgeB,
        rng: createDeterministicRng(0x2002),
        clock,
        nowMs: () => nowMs,
      });
      net.bindService('A', linkA);
      net.bindService('B', linkB);

      expect((await linkA.syncIdentityToEngine(true)).ok).toBe(true);
      expect((await linkB.syncIdentityToEngine(true)).ok).toBe(true);

      const stateA = linkA.getPublicState();
      const stateB = linkB.getPublicState();
      expect(stateA.teamFingerprint).toBe(stateB.teamFingerprint);
      expect(stateA.roomKeyFingerprintHex).toBe(stateB.roomKeyFingerprintHex);
      expect(stateA.defaultPriority).toBe(2); // admin
      expect(stateB.defaultPriority).toBe(0); // member

      const peerA = stateA.localPeerIdHex!;
      const peerB = stateB.localPeerIdHex!;

      // Both discover each other -> strictly lower peerId initiates automatically
      net.emitTo('A', { type: 'peers', peers: [makePeerSnapshot(peerB, '10.0.0.2')], tsMs: nowMs });
      net.emitTo('B', { type: 'peers', peers: [makePeerSnapshot(peerA, '10.0.0.1')], tsMs: nowMs });
      await net.flush();

      const afterA = linkA.getPublicState();
      const afterB = linkB.getPublicState();
      expect(afterA.links).toHaveLength(1);
      expect(afterB.links).toHaveLength(1);
      expect(afterA.links[0].state).toBe('ESTABLISHED');
      expect(afterB.links[0].state).toBe('ESTABLISHED');
      expect(net.getNode('A').authenticatedPeers.has(peerB)).toBe(true);
      expect(net.getNode('B').authenticatedPeers.has(peerA)).toBe(true);

      const expectedInitiatorIsA = comparePeerIdsUnsigned(peerA, peerB) < 0;
      expect(afterA.links[0].role).toBe(expectedInitiatorIsA ? 'initiator' : 'responder');
      expect(afterB.links[0].role).toBe(expectedInitiatorIsA ? 'responder' : 'initiator');

      // Exchange 100 messages each way (+ 0B and 4,096B)
      const receivedByA: Uint8Array[] = [];
      const receivedByB: Uint8Array[] = [];
      linkA.subscribeMessages((_id, payload) => receivedByA.push(payload));
      linkB.subscribeMessages((_id, payload) => receivedByB.push(payload));

      const linkIdA = afterA.links[0].linkId;
      const linkIdB = afterB.links[0].linkId;

      for (let i = 0; i < 100; i += 1) {
        expect((await linkA.sendTextMessage(linkIdA, `from-A-${i}`)).ok).toBe(true);
        expect((await linkB.sendTextMessage(linkIdB, `from-B-${i}`)).ok).toBe(true);
      }
      expect((await linkA.sendBinaryMessage(linkIdA, new Uint8Array(0))).ok).toBe(true);
      const big4k = new Uint8Array(4_096).fill(0xab);
      expect((await linkB.sendBinaryMessage(linkIdB, big4k)).ok).toBe(true);
      await net.flush();

      expect(receivedByB).toHaveLength(101);
      expect(receivedByA).toHaveLength(101);
      expect(receivedByB[100].byteLength).toBe(0);
      expect(receivedByA[100]).toEqual(big4k);
      expect(linkA.getPublicState().totalTxMessages).toBe(101);
      expect(linkA.getPublicState().totalRxMessages).toBe(101);
      expect(linkB.getPublicState().totalTxMessages).toBe(101);
      expect(linkB.getPublicState().totalRxMessages).toBe(101);

      // Secret hygiene: signing seeds, root seed, and room keys must NEVER appear in logs, events, or public state!
      const secrets: string[] = [];
      for (const s of [storeA, storeB]) {
        for (const k of [
          IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED,
          IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED,
          IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED,
        ]) {
          const raw = s.map.get(k);
          if (raw && raw.byteLength > 1) {
            secrets.push(bytesToHex(raw.slice(1)));
          }
        }
      }
      const rkA = await idA.getRoomKey(1);
      if (rkA.ok && rkA.value) {
        secrets.push(bytesToHex(rkA.value.key));
      }

      const dump = (
        loggedStrings.join('\n') +
        '\n' +
        JSON.stringify(linkA.getPublicState()) +
        '\n' +
        JSON.stringify(linkB.getPublicState()) +
        '\n' +
        JSON.stringify(net.recordedEvents) +
        '\n' +
        net.recordedBridgeCalls.join('\n')
      ).toLowerCase();

      expect(secrets.length).toBeGreaterThanOrEqual(6);
      for (const sec of secrets) {
        expect(dump).not.toContain(sec);
        expect(dump).not.toContain(sec.slice(0, 16));
      }
    } finally {
      unsubscribeLogs();
    }
  });

  it('rejects wrong team, revoked peer, expectedPeerId mismatch (+backoff), handshake deadline, HS1 flood, and duplicate links', async () => {
    let nowMs = 1_700_000_000_000;
    const clock: Clock = { nowSec: () => Math.floor(nowMs / 1000) };

    // 1. Wrong team
    {
      const net = new FakeNativeNetwork();
      const id1 = new IdentityService({
        store: new InMemorySecretStore(),
        rng: createDeterministicRng(0x3001),
        clock,
      });
      const id2 = new IdentityService({
        store: new InMemorySecretStore(),
        rng: createDeterministicRng(0x3002),
        clock,
      });
      expect((await id1.createTeam('Team-1', 'A')).ok).toBe(true);
      expect((await id2.createTeam('Team-2', 'B')).ok).toBe(true);

      const l1 = new LinkService({
        identityService: id1,
        bridge: net.registerNode('N1'),
        rng: createDeterministicRng(0x3011),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      const l2 = new LinkService({
        identityService: id2,
        bridge: net.registerNode('N2'),
        rng: createDeterministicRng(0x3012),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      net.bindService('N1', l1);
      net.bindService('N2', l2);
      await l1.syncIdentityToEngine(true);
      await l2.syncIdentityToEngine(true);

      await l1.connectPeer(l2.getPublicState().localPeerIdHex!);
      await net.flush();
      expect(l1.getPublicState().links).toHaveLength(0);
      expect(l2.getPublicState().links).toHaveLength(0);
      expect(l2.getPublicState().lastFailureReason).toBe('TEAM_MISMATCH');
    }

    // 2. Revoked peer
    {
      const { storeA, idA, idB } = await setupProvisionedPair(clock, 0x3101, 0x3102);
      const net = new FakeNativeNetwork();
      const lA = new LinkService({
        identityService: idA,
        bridge: net.registerNode('A'),
        rng: createDeterministicRng(0x3111),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      const lB = new LinkService({
        identityService: idB,
        bridge: net.registerNode('B'),
        rng: createDeterministicRng(0x3112),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      net.bindService('A', lA);
      net.bindService('B', lB);
      await lA.syncIdentityToEngine(true);
      await lB.syncIdentityToEngine(true);

      // Admin A revokes Member B in A's directory
      const rootSeed = storeA.map.get(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED)!.slice(1);
      const root = teamRootFromSeed(rootSeed);
      const peerBHex = lB.getPublicState().localPeerIdHex!;
      const revBytes = issueRevocation(
        {
          teamId: root.teamId,
          revokedPeerId: hexToBytes(peerBHex),
          revSeq: 1,
          issuedAt: clock.nowSec(),
        },
        root.privateKey
      );
      expect(lA.getDirectory()!.addRevocation(revBytes).ok).toBe(true);

      await lA.connectPeer(peerBHex);
      await net.flush();
      expect(lA.getPublicState().links).toHaveLength(0);
      expect(lA.getPublicState().lastFailureReason).toBe('REVOKED');
    }

    // 3. expectedPeerId mismatch -> closed + exponential backoff (5s)
    {
      const { idA, idB } = await setupProvisionedPair(clock, 0x3201, 0x3202);
      const net = new FakeNativeNetwork();
      const bridgeA = net.registerNode('A');
      const bridgeB = net.registerNode('B');
      const lA = new LinkService({
        identityService: idA,
        bridge: bridgeA,
        rng: createDeterministicRng(0x3211),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      const lB = new LinkService({
        identityService: idB,
        bridge: bridgeB,
        rng: createDeterministicRng(0x3212),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      net.bindService('A', lA);
      net.bindService('B', lB);
      await lA.syncIdentityToEngine(true);
      await lB.syncIdentityToEngine(true);

      // Spoof peer B's registered peerId on fake network as a wrong claimedPeerId
      const spoofedClaimedPeerId = 'cc'.repeat(32);
      net.getNode('B').localPeerIdHex = spoofedClaimedPeerId;

      await lA.connectPeer(spoofedClaimedPeerId);
      await net.flush();
      expect(lA.getPublicState().links).toHaveLength(0);
      expect(lA.getPublicState().lastFailureReason).toBe('PEER_MISMATCH');
      const backoff = lA.getBackoffState(spoofedClaimedPeerId);
      expect(backoff).not.toBeNull();
      expect(backoff!.failures).toBeGreaterThanOrEqual(1);
      expect(backoff!.nextAllowedMs).toBeGreaterThanOrEqual(nowMs + LINK_BACKOFF_BASE_MS);
    }

    // 4. Handshake deadline exceeded
    {
      const { idA, idB } = await setupProvisionedPair(clock, 0x3301, 0x3302);
      const net = new FakeNativeNetwork();
      const lA = new LinkService({
        identityService: idA,
        bridge: net.registerNode('A'),
        rng: createDeterministicRng(0x3311),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      const lB = new LinkService({
        identityService: idB,
        bridge: net.registerNode('B'),
        rng: createDeterministicRng(0x3312),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      net.bindService('A', lA);
      net.bindService('B', lB);
      await lA.syncIdentityToEngine(true);
      await lB.syncIdentityToEngine(true);

      await lA.connectPeer(lB.getPublicState().localPeerIdHex!);
      // Flush only linkOpened + HS1, then jump clock past 10s deadline before HS2 arrives
      await net.flush(2);
      nowMs += 15_000;
      await net.flush();
      expect(lA.getPublicState().links).toHaveLength(0);
      expect(
        lA.getPublicState().lastFailureReason === 'TIMED_OUT' ||
          lB.getPublicState().lastFailureReason === 'TIMED_OUT'
      ).toBe(true);
    }

    // 5. HS1 flood (concurrency limit 2 + queue limit 8 -> excess closed with JS_HANDSHAKE_QUEUE_FULL)
    {
      const { idA } = await setupProvisionedPair(clock, 0x3401, 0x3402);
      const closedReasons: string[] = [];
      const floodBridge: LinkNativeBridge = {
        setLocalIdentity: async () => ({ ok: true }),
        setRoomKey: async () => ({ ok: true }),
        connectLink: async () => ({ ok: false, reason: 'UNUSED' }),
        sendHandshakeFrame: async () => ({ ok: true }),
        setSessionKeys: async () => ({ ok: true }),
        sendMessage: async () => ({ ok: true }),
        closeLink: async (p) => {
          closedReasons.push(p.reason ?? 'CLOSED');
          return { ok: true };
        },
        setPeerAuthenticated: async () => ({ ok: true }),
      };

      const responder = new LinkService({
        identityService: idA,
        bridge: floodBridge,
        rng: createDeterministicRng(0x3411),
        clock,
        nowMs: () => nowMs,
        maxConcurrentHandshakes: 2,
        maxPendingHandshakes: 3,
      });
      await responder.syncIdentityToEngine(true);

      // Open 8 inbound links and feed a valid-length HS1 frame with matching teamId so responder stays in AWAIT_HS3
      const teamIdHex = responder.getPublicState().teamIdHex!;
      const hs1BodyHex = '01' + teamIdHex + '11'.repeat(32) + '22'.repeat(32); // 97 bytes
      const hs1FrameHex = '100100000061' + hs1BodyHex;

      for (let i = 1; i <= 8; i += 1) {
        const lid = `flood-${i}`;
        responder.handleEngineEvent({
          type: 'linkOpened',
          linkId: lid,
          role: 'responder',
          tsMs: nowMs,
        });
        responder.handleEngineEvent({
          type: 'linkHandshakeFrame',
          linkId: lid,
          frameHex: hs1FrameHex,
          tsMs: nowMs,
        });
      }
      await Promise.resolve();
      await Promise.resolve();

      // 2 active + 3 queued = 5 accepted; remaining 3 must be rejected with JS_HANDSHAKE_QUEUE_FULL
      const queueFullCount = closedReasons.filter((r) => r === 'JS_HANDSHAKE_QUEUE_FULL').length;
      expect(queueFullCount).toBe(3);
    }

    // 6. Duplicate link: a newer authenticated link for the same peer replaces the older one
    {
      const { idA, idB } = await setupProvisionedPair(clock, 0x3501, 0x3502);
      const net = new FakeNativeNetwork();
      const bridgeA = net.registerNode('A');
      const bridgeB = net.registerNode('B');
      const lA = new LinkService({
        identityService: idA,
        bridge: bridgeA,
        rng: createDeterministicRng(0x3511),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      const lB = new LinkService({
        identityService: idB,
        bridge: bridgeB,
        rng: createDeterministicRng(0x3512),
        clock,
        nowMs: () => nowMs,
        scheduleRetry: () => () => undefined,
      });
      net.bindService('A', lA);
      net.bindService('B', lB);
      await lA.syncIdentityToEngine(true);
      await lB.syncIdentityToEngine(true);

      const peerA = lA.getPublicState().localPeerIdHex!;
      const peerB = lB.getPublicState().localPeerIdHex!;
      await lA.connectPeer(peerB);
      await net.flush();
      expect(lA.getPublicState().links).toHaveLength(1);
      const originalLinkIdA = lA.getPublicState().links[0].linkId;

      // Force a second simultaneous link from B -> A (bypassing initiator rule)
      const secondConn = await bridgeB.connectLink({ peerIdHex: peerA });
      expect(secondConn.ok).toBe(true);
      await net.flush();

      // Newest wins: the original link closed (REPLACED_BY_NEWER_LINK), the new one is ESTABLISHED.
      expect(lA.getPublicState().links).toHaveLength(1);
      expect(lA.getPublicState().links[0].linkId).not.toBe(originalLinkIdA);
      expect(lA.getPublicState().links[0].state).toBe('ESTABLISHED');
      expect(lA.getPublicState().links[0].peerIdHex).toBe(peerB);
      expect(lB.getPublicState().links).toHaveLength(1);
      expect(lB.getPublicState().links[0].state).toBe('ESTABLISHED');
      // A replaced link is not a peer failure: no backoff / failure reason recorded.
      expect(lA.getPublicState().lastFailureReason).not.toBe('REPLACED_BY_NEWER_LINK');
    }
  });

  it('admin revoke (ADR-035): closes the open link, survives identity re-sync, blocks auto-connect and handshakes', async () => {
    const nowMs = 1_700_000_000_000;
    const clock: Clock = { nowSec: () => Math.floor(nowMs / 1000) };
    const { idA, idB } = await setupProvisionedPair(clock, 0x5101, 0x5102);
    const net = new FakeNativeNetwork();
    const lA = new LinkService({
      identityService: idA,
      bridge: net.registerNode('A'),
      rng: createDeterministicRng(0x5111),
      clock,
      nowMs: () => nowMs,
      scheduleRetry: () => () => undefined,
    });
    const lB = new LinkService({
      identityService: idB,
      bridge: net.registerNode('B'),
      rng: createDeterministicRng(0x5112),
      clock,
      nowMs: () => nowMs,
      scheduleRetry: () => () => undefined,
    });
    net.bindService('A', lA);
    net.bindService('B', lB);
    await lA.syncIdentityToEngine(true);
    await lB.syncIdentityToEngine(true);
    const peerA = lA.getPublicState().localPeerIdHex!;
    const peerB = lB.getPublicState().localPeerIdHex!;

    net.emitTo('A', { type: 'peers', peers: [makePeerSnapshot(peerB, '10.0.0.2')], tsMs: nowMs });
    net.emitTo('B', { type: 'peers', peers: [makePeerSnapshot(peerA, '10.0.0.1')], tsMs: nowMs });
    await net.flush();
    expect(lA.getPublicState().links[0]?.state).toBe('ESTABLISHED');

    // Only the admin may revoke, and never itself.
    const notAdmin = await idB.revokeMember(hexToBytes(peerA));
    expect(!notAdmin.ok && notAdmin.error.code).toBe('NOT_ADMIN');
    const self = await idA.revokeMember(hexToBytes(peerA));
    expect(!self.ok && self.error.code).toBe('CANNOT_REVOKE_SELF');

    const rev = await idA.revokeMember(hexToBytes(peerB));
    if (!rev.ok) {
      throw new Error('revokeMember failed');
    }
    expect(await lA.applyRevocations([rev.value])).toBe(1);
    await net.flush();
    expect(lA.getPublicState().links).toHaveLength(0);
    expect(lB.getPublicState().links).toHaveLength(0);
    expect(lA.getDirectory()!.isRevoked(hexToBytes(peerB))).toBe(true);

    // A new directory (engine restart) keeps the revocation; B is not auto-connected again.
    await lA.syncIdentityToEngine(true);
    expect(lA.getDirectory()!.isRevoked(hexToBytes(peerB))).toBe(true);
    net.emitTo('A', { type: 'peers', peers: [makePeerSnapshot(peerB, '10.0.0.3')], tsMs: nowMs });
    await net.flush();
    expect(lA.getPublicState().links).toHaveLength(0);

    // B dialing A is refused by A's handshake.
    await lB.connectPeer(peerA);
    await net.flush();
    expect(lA.getPublicState().links).toHaveLength(0);
    expect(lA.getPublicState().lastFailureReason).toBe('REVOKED');

    // Bytes that do not verify against the team root are ignored.
    const forged = rev.value.slice();
    forged[forged.length - 1] ^= 0xff;
    const { idA: otherAdmin } = await setupProvisionedPair(clock, 0x5201, 0x5202);
    const foreign = await otherAdmin.revokeMember(hexToBytes(peerA));
    expect(foreign.ok).toBe(true);
    const lA2 = new LinkService({
      identityService: idA,
      bridge: new FakeNativeNetwork().registerNode('X'),
      rng: createDeterministicRng(0x5121),
      clock,
      nowMs: () => nowMs,
    });
    await lA2.syncIdentityToEngine(true);
    await lA2.applyRevocations([forged, foreign.ok ? foreign.value : new Uint8Array(0)]);
    expect(lA2.getDirectory()!.isRevoked(hexToBytes(peerB))).toBe(false);
    expect(lA2.getDirectory()!.isRevoked(hexToBytes(peerA))).toBe(false);
  });

  it('reconnect backoff rules with fake clock: PEER_NOT_FOUND, peer appear/addr change, networkChanged, remote close 1s then exponential 5s->300s', async () => {
    const clock: Clock = { nowSec: () => 1_700_000_000 };
    let nowMs = 100_000;
    const { idA } = await setupProvisionedPair(clock, 0x4101, 0x4102);

    interface ScheduledTimer {
      id: number;
      dueMs: number;
      cancelled: boolean;
      fn: () => void;
    }
    let nextTimerId = 1;
    const timers: ScheduledTimer[] = [];
    const scheduleRetry = (fn: () => void, delayMs: number): (() => void) => {
      const entry: ScheduledTimer = {
        id: nextTimerId++,
        dueMs: nowMs + delayMs,
        cancelled: false,
        fn,
      };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };
    const advanceTo = async (targetMs: number) => {
      nowMs = targetMs;
      while (true) {
        const due = timers
          .filter((t) => !t.cancelled && t.dueMs <= nowMs)
          .sort((a, b) => a.dueMs - b.dueMs);
        if (due.length === 0) break;
        const next = due[0];
        next.cancelled = true;
        next.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    let connectBehavior: (peerIdHex: string) => EngineConnectLinkResult = () => ({
      ok: false,
      reason: 'PEER_NOT_FOUND',
    });
    const connectCalls: { peerIdHex: string; atMs: number }[] = [];
    let linkSeq = 1;

    const bridge: LinkNativeBridge = {
      setLocalIdentity: async () => ({ ok: true }),
      setRoomKey: async () => ({ ok: true }),
      connectLink: async (params) => {
        connectCalls.push({ peerIdHex: params.peerIdHex, atMs: nowMs });
        return connectBehavior(params.peerIdHex);
      },
      sendHandshakeFrame: async () => ({ ok: true }),
      setSessionKeys: async () => ({ ok: true }),
      sendMessage: async () => ({ ok: true }),
      closeLink: async () => ({ ok: true }),
      setPeerAuthenticated: async () => ({ ok: true }),
    };

    const service = new LinkService({
      identityService: idA,
      bridge,
      rng: createDeterministicRng(0x4111),
      clock,
      nowMs: () => nowMs,
      scheduleRetry,
    });
    await service.syncIdentityToEngine(true);

    // Choose a remote peerId strictly greater than local so local is always the initiator
    const remotePeerHex = 'ff'.repeat(32);
    const makePeer = (ip: string, tcpPort = 50015) => ({
      peerIdHex: remotePeerHex,
      shortIdHex: remotePeerHex.slice(0, 16),
      ip,
      udpPort: 50005,
      tcpPort,
      authenticated: false,
      nsdPresent: true,
      linkOpen: false,
      shortIdCollision: false,
      lastSeenMs: nowMs,
    });

    // 1) PEER_NOT_FOUND must NOT create or increase backoff, nor schedule a retry timer
    connectBehavior = () => ({ ok: false, reason: 'PEER_NOT_FOUND' });
    const resNotFound = await service.connectPeer(remotePeerHex);
    expect(resNotFound).toEqual({ ok: false, reason: 'PEER_NOT_FOUND' });
    expect(service.getBackoffState(remotePeerHex)).toBeNull();
    expect(service.getPublicState().failedHandshakes).toBe(0);
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);

    // 2) Failed connect / handshake backs off 5s -> 10s -> 20s -> 40s -> 80s -> 160s -> 300s (cap)
    connectBehavior = () => ({ ok: false, reason: 'CONNECT_FAILED' });
    service.handlePeersUpdated([makePeer('172.20.10.6')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(connectCalls).toHaveLength(2); // #1 was PEER_NOT_FOUND, #2 was auto-connect
    const expectedDelays = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const bo = service.getBackoffState(remotePeerHex);
      expect(bo).not.toBeNull();
      expect(bo!.failures).toBe(i + 1);
      expect(bo!.nextAllowedMs - nowMs).toBe(expectedDelays[i]);
      if (i < expectedDelays.length - 1) {
        await advanceTo(bo!.nextAllowedMs);
      }
    }

    // 3) Peer disappears then re-appears -> resets backoff and tries at once
    service.handlePeersUpdated([]);
    const callsBeforeAppear = connectCalls.length;
    service.handlePeersUpdated([makePeer('172.20.10.6')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(connectCalls.length).toBe(callsBeforeAppear + 1);
    expect(service.getBackoffState(remotePeerHex)!.failures).toBe(1);

    // 4) Peer address changes -> resets backoff and tries at once
    const callsBeforeAddrChange = connectCalls.length;
    service.handlePeersUpdated([makePeer('172.20.10.7')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(connectCalls.length).toBe(callsBeforeAddrChange + 1);
    expect(service.getBackoffState(remotePeerHex)!.failures).toBe(1);

    // 5) networkChanged(available=true) -> resets backoff and tries at once
    const callsBeforeNetChange = connectCalls.length;
    service.handleEngineEvent({
      type: 'networkChanged',
      available: true,
      boundAddress: '172.20.10.5',
      tsMs: nowMs,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(connectCalls.length).toBe(callsBeforeNetChange + 1);
    expect(service.getBackoffState(remotePeerHex)!.failures).toBe(1);

    // 6) Established link closed remotely -> retry after 1s, then normal 5s backoff on failure
    connectBehavior = () => ({ ok: true, linkId: `tcp-${linkSeq++}` });
    service.handleEngineEvent({
      type: 'networkChanged',
      available: true,
      boundAddress: '172.20.10.5',
      tsMs: nowMs,
    });
    await Promise.resolve();
    await Promise.resolve();
    const establishedLinkId = `tcp-${linkSeq - 1}`;
    service.handleEngineEvent({
      type: 'linkEstablished',
      linkId: establishedLinkId,
      peerIdHex: remotePeerHex,
      tsMs: nowMs,
    });
    expect(service.getBackoffState(remotePeerHex)).toBeNull();

    // Remote side closes established link; next connect attempt will fail
    connectBehavior = () => ({ ok: false, reason: 'CONNECT_FAILED' });
    const callsBeforeClose = connectCalls.length;
    service.handleEngineEvent({
      type: 'linkClosed',
      linkId: establishedLinkId,
      reason: 'EOF',
      tsMs: nowMs,
    });
    // Not yet at +999 ms
    await advanceTo(nowMs + 999);
    expect(connectCalls.length).toBe(callsBeforeClose);
    // Fires at +1,000 ms, fails, and falls back to normal 5 s backoff
    await advanceTo(nowMs + 1);
    expect(connectCalls.length).toBe(callsBeforeClose + 1);
    const afterRemoteCloseBo = service.getBackoffState(remotePeerHex);
    expect(afterRemoteCloseBo).not.toBeNull();
    expect(afterRemoteCloseBo!.failures).toBe(1);
    expect(afterRemoteCloseBo!.nextAllowedMs - nowMs).toBe(5_000);
  });
});
