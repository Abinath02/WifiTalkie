import type { RandomSource } from '../../core/crypto';
import { IdentityService, MAX_ROOMS, MemberRole, type SecretStore } from '../../core/identity';
import { bytesToHex } from '../../core/protocol';
import type { EngineNetActionResult } from '../engine';
import {
  KEYS_MSG_VERSION,
  KeyDistributionService,
  decodeKeysMessage,
  encodeKeysMessage,
  type KeyDistTransport,
} from '../keyDist';
import {
  LinkChannel,
  type LinkChannelListener,
  type LinkChannelValue,
  type LinkLifecycleEvent,
} from '../link';

function makeRng(seed: number): RandomSource {
  let state = seed >>> 0 || 1;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        out[i] = state & 0xff;
      }
      return out;
    },
  };
}

function makeStore(): SecretStore {
  const map = new Map<string, Uint8Array>();
  return {
    async get(key) {
      return map.get(key)?.slice() ?? null;
    },
    async set(key, value) {
      map.set(key, value.slice());
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

const clock = { nowSec: () => 1_800_000_000 };

/** In-memory mesh of links; messages are delivered asynchronously, in order. */
class FakeMesh {
  public readonly nodes = new Map<string, FakeNode>();
  private pending: (() => void)[] = [];
  private nextLink = 0;

  public node(name: string, peerIdHex: string): FakeNode {
    const n = new FakeNode(this, name, peerIdHex);
    this.nodes.set(name, n);
    return n;
  }

  public connect(a: FakeNode, b: FakeNode): void {
    const id = `L${(this.nextLink += 1)}`;
    a.links.set(id, b);
    b.links.set(id, a);
    a.emitLifecycle({ type: 'established', linkId: id, peerIdHex: b.peerIdHex, role: 'initiator' });
    b.emitLifecycle({ type: 'established', linkId: id, peerIdHex: a.peerIdHex, role: 'responder' });
  }

  public deliver(fn: () => void): void {
    this.pending.push(fn);
  }

  /** Runs deliveries and service queues until nothing moves. */
  public async settle(services: KeyDistributionService[]): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      await Promise.all(services.map((s) => s.whenIdle()));
      if (this.pending.length === 0) {
        await new Promise<void>((r) => setImmediate(() => r()));
        await Promise.all(services.map((s) => s.whenIdle()));
        if (this.pending.length === 0) {
          return;
        }
      }
      const batch = this.pending.splice(0);
      for (const fn of batch) {
        fn();
      }
    }
    throw new Error('mesh did not settle');
  }
}

class FakeNode implements KeyDistTransport {
  public readonly links = new Map<string, FakeNode>();
  public readonly sent: { linkId: string; grants: number }[] = [];
  public refreshCount = 0;
  private readonly channelListeners = new Set<LinkChannelListener>();
  private readonly lifecycleListeners = new Set<(e: LinkLifecycleEvent) => void>();

  public constructor(
    private readonly mesh: FakeMesh,
    public readonly name: string,
    public readonly peerIdHex: string
  ) {}

  public subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void {
    if (channel === LinkChannel.KEYS) {
      this.channelListeners.add(listener);
    }
    return () => this.channelListeners.delete(listener);
  }

  public subscribeLifecycle(listener: (e: LinkLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  public emitLifecycle(e: LinkLifecycleEvent): void {
    for (const l of this.lifecycleListeners) l(e);
  }

  public receive(linkId: string, body: Uint8Array): void {
    const from = this.links.get(linkId)?.peerIdHex ?? null;
    for (const l of this.channelListeners) l(linkId, body, from);
  }

  public async sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult> {
    const peer = this.links.get(linkId);
    if (!peer || channel !== LinkChannel.KEYS) {
      return { ok: false, reason: 'NO_LINK' };
    }
    this.sent.push({ linkId, grants: body[1] });
    const copy = body.slice();
    this.mesh.deliver(() => peer.receive(linkId, copy));
    return { ok: true };
  }

  public getEstablishedLinks(): { linkId: string; peerIdHex: string }[] {
    return Array.from(this.links, ([linkId, n]) => ({ linkId, peerIdHex: n.peerIdHex }));
  }

  public async refreshRoomKeys(): Promise<EngineNetActionResult> {
    this.refreshCount += 1;
    return { ok: true };
  }
}

async function makeTeam(memberNames: string[]) {
  const admin = new IdentityService({ store: makeStore(), rng: makeRng(0x7001), clock });
  const team = await admin.createTeam('Key Team', 'Admin');
  if (!team.ok) throw new Error('createTeam');
  const members: { name: string; id: IdentityService; certBytes: Uint8Array }[] = [];
  for (let i = 0; i < memberNames.length; i += 1) {
    const id = new IdentityService({ store: makeStore(), rng: makeRng(0x7100 + i), clock });
    expect(id.parseInvite(team.value.inviteText).ok).toBe(true);
    expect((await id.confirmInvite()).ok).toBe(true);
    const jr = await id.createJoinRequest(memberNames[i]);
    if (!jr.ok) throw new Error('join request');
    const w = await admin.issueWelcome(jr.value.requestText, MemberRole.MEMBER);
    if (!w.ok) throw new Error('welcome');
    expect((await id.acceptWelcome(w.value.welcomeText)).ok).toBe(true);
    members.push({ name: memberNames[i], id, certBytes: w.value.certBytes });
  }
  const adminCert = await admin.getOwnCertBytes();
  if (!adminCert.ok || adminCert.value === null) throw new Error('admin cert');
  return { admin, adminCert: adminCert.value, members };
}

async function peerHex(id: IdentityService): Promise<string> {
  const s = await id.getPublicState();
  if (!s.ok || !s.value.devicePeerId) throw new Error('no peer id');
  return s.value.devicePeerId;
}

async function roomKeyHex(id: IdentityService): Promise<{ epoch: number; key: string }> {
  const s = await id.getPublicState();
  if (!s.ok) throw new Error('state');
  const epoch = s.value.rooms.find((r) => r.roomId === 1)!.epoch;
  const k = await id.getRoomKey(1, epoch);
  if (!k.ok || k.value === null) throw new Error('no key');
  return { epoch, key: bytesToHex(k.value.key) };
}

describe('services/keyDist (ADR-036 room key rotation delivery)', () => {
  it('encodes and decodes KEYS messages, rejecting malformed bodies', () => {
    const g = new Uint8Array(214).fill(7);
    const body = encodeKeysMessage([g, g]);
    expect(body[0]).toBe(KEYS_MSG_VERSION);
    expect(decodeKeysMessage(body)).toHaveLength(2);
    expect(decodeKeysMessage(body.slice(0, body.length - 1))).toBeNull();
    expect(decodeKeysMessage(new Uint8Array([9, 0]))).toBeNull();
    expect(() => encodeKeysMessage([new Uint8Array(10)])).toThrow(RangeError);
  });

  it('admin rotation reaches a member through a relay, a late joiner, and survives an admin restart', async () => {
    const { admin, adminCert, members } = await makeTeam(['B', 'C', 'D']);
    const [b, c, d] = members;
    const roster = [adminCert, b.certBytes, c.certBytes, d.certBytes];
    const chat = { getMemberCertBytes: async () => roster };

    const mesh = new FakeMesh();
    const nA = mesh.node('A', await peerHex(admin));
    const nB = mesh.node('B', await peerHex(b.id));
    const nC = mesh.node('C', await peerHex(c.id));
    const nD = mesh.node('D', await peerHex(d.id));
    const svc = (n: FakeNode, id: IdentityService) =>
      new KeyDistributionService({ link: n, identity: id, chat });
    let sA = svc(nA, admin);
    const sB = svc(nB, b.id);
    const sC = svc(nC, c.id);
    const sD = svc(nD, d.id);
    for (const s of [sA, sB, sC, sD]) s.start();

    const before = await roomKeyHex(admin);
    mesh.connect(nA, nB);
    await mesh.settle([sA, sB, sC, sD]);
    // Same epoch already held: nothing changes on B.
    expect(nB.refreshCount).toBe(0);

    // Only the admin can rotate.
    const notAdmin = await sB.rotateNow();
    expect(!notAdmin.ok && notAdmin.error.code).toBe('NOT_ADMIN');

    const rot = await sA.rotateNow();
    expect(rot.ok).toBe(true);
    await mesh.settle([sA, sB, sC, sD]);
    const afterA = await roomKeyHex(admin);
    expect(afterA.epoch).not.toBe(before.epoch);
    expect(afterA.key).not.toBe(before.key);
    expect(nA.refreshCount).toBe(1);
    expect(await roomKeyHex(b.id)).toEqual(afterA);
    expect(nB.refreshCount).toBe(1);
    // B kept the old epoch as previous, so talk from a teammate still on it decodes.
    expect((await b.id.listRoomEpochs(1)).ok).toBe(true);
    const bEpochs = await b.id.listRoomEpochs(1);
    expect(bEpochs.ok && bEpochs.value).toEqual([afterA.epoch, before.epoch]);

    // C was offline; it connects only to B, which relays C's grant from its mailbox.
    expect((await roomKeyHex(c.id)).epoch).toBe(before.epoch);
    mesh.connect(nB, nC);
    await mesh.settle([sA, sB, sC, sD]);
    expect(await roomKeyHex(c.id)).toEqual(afterA);
    expect(sC.getPublicState().grantsAccepted).toBe(1);

    // Admin restarts (empty mailbox); D, never seen since, connects straight to A.
    sA.stop();
    sA = svc(nA, admin);
    sA.start();
    mesh.connect(nA, nD);
    await mesh.settle([sA, sB, sC, sD]);
    expect(await roomKeyHex(d.id)).toEqual(afterA);

    // A grant is useless to anyone but its recipient: B cannot open C's grant.
    const cGrants = await admin.createCurrentKeyGrants([c.certBytes]);
    if (!cGrants.ok) throw new Error('grants');
    const wrong = await b.id.acceptKeyGrant(cGrants.value[0]);
    expect(!wrong.ok && wrong.error.code).toBe('KEYGRANT_FAILED');
  });

  it('rejects junk and tampered grants and never forwards them', async () => {
    const { admin, adminCert, members } = await makeTeam(['B', 'C']);
    const [b, c] = members;
    const chat = { getMemberCertBytes: async () => [adminCert, b.certBytes, c.certBytes] };
    const mesh = new FakeMesh();
    const nB = mesh.node('B', await peerHex(b.id));
    const nC = mesh.node('C', await peerHex(c.id));
    const nX = mesh.node('X', 'ee'.repeat(32));
    const sB = new KeyDistributionService({ link: nB, identity: b.id, chat });
    sB.start();
    mesh.connect(nX, nB);
    mesh.connect(nB, nC);
    await mesh.settle([sB]);
    const sentBefore = nB.sent.length;

    const grants = await admin.createCurrentKeyGrants([c.certBytes]);
    if (!grants.ok) throw new Error('grants');
    const tampered = grants.value[0].slice();
    tampered[120] ^= 0x01;
    const xLink = Array.from(nX.links.keys())[0];
    await nX.sendChannelMessage(xLink, LinkChannel.KEYS, encodeKeysMessage([tampered]));
    await nX.sendChannelMessage(xLink, LinkChannel.KEYS, new Uint8Array([1, 3, 0]));
    await mesh.settle([sB]);

    expect(sB.getPublicState().grantsRejected).toBe(2);
    expect(sB.getPublicState().mailboxSize).toBe(0);
    expect(nB.sent.length).toBe(sentBefore);

    // The genuine grant is kept and forwarded to C's link only once.
    await nX.sendChannelMessage(xLink, LinkChannel.KEYS, encodeKeysMessage(grants.value));
    await nX.sendChannelMessage(xLink, LinkChannel.KEYS, encodeKeysMessage(grants.value));
    await mesh.settle([sB]);
    expect(sB.getPublicState().mailboxSize).toBe(1);
    expect(nB.sent.length).toBe(sentBefore + 1);
    expect(await roomKeyHex(c.id)).toEqual(await roomKeyHex(admin)); // C never needed it
  });
});

describe('services/keyDist channels (ADR-038)', () => {
  async function roomsOf(id: IdentityService): Promise<number[]> {
    const s = await id.getPublicState();
    if (!s.ok) throw new Error('state');
    return s.value.rooms.map((r) => r.roomId).sort((x, y) => x - y);
  }

  it('admin adds a channel; members get its key live, through a relay and after an admin restart', async () => {
    const { admin, adminCert, members } = await makeTeam(['B', 'C', 'D']);
    const [b, c, d] = members;
    const roster = [adminCert, b.certBytes, c.certBytes, d.certBytes];
    const chat = { getMemberCertBytes: async () => roster };
    const mesh = new FakeMesh();
    const nA = mesh.node('A', await peerHex(admin));
    const nB = mesh.node('B', await peerHex(b.id));
    const nC = mesh.node('C', await peerHex(c.id));
    const nD = mesh.node('D', await peerHex(d.id));
    const svc = (n: FakeNode, id: IdentityService) =>
      new KeyDistributionService({ link: n, identity: id, chat });
    let sA = svc(nA, admin);
    const sB = svc(nB, b.id);
    const sC = svc(nC, c.id);
    const sD = svc(nD, d.id);
    for (const s of [sA, sB, sC, sD]) s.start();
    mesh.connect(nA, nB);
    await mesh.settle([sA, sB, sC, sD]);

    const notAdmin = await sB.addChannelNow();
    expect(!notAdmin.ok && notAdmin.error.code).toBe('NOT_ADMIN');
    expect(await roomsOf(b.id)).toEqual([1]);

    const added = await sA.addChannelNow();
    expect(added.ok && added.value).toEqual({ roomId: 2, keyEpoch: 1 });
    await mesh.settle([sA, sB, sC, sD]);
    expect(nA.refreshCount).toBe(1);
    expect(await roomsOf(admin)).toEqual([1, 2]);
    expect(await roomsOf(b.id)).toEqual([1, 2]);
    expect(nB.refreshCount).toBe(1);
    const aKey = await admin.getRoomKey(2, 1);
    const bKey = await b.id.getRoomKey(2, 1);
    expect(aKey.ok && bKey.ok && bKey.value !== null && aKey.value !== null).toBe(true);
    if (aKey.ok && bKey.ok && aKey.value && bKey.value) {
      expect(bytesToHex(bKey.value.key)).toBe(bytesToHex(aKey.value.key));
    }
    // Channel 1 is untouched.
    expect((await roomKeyHex(b.id)).epoch).toBe((await roomKeyHex(admin)).epoch);

    // C was offline and reaches only B, which relays C's channel-2 grant.
    mesh.connect(nB, nC);
    await mesh.settle([sA, sB, sC, sD]);
    expect(await roomsOf(c.id)).toEqual([1, 2]);

    // Admin restarts (empty mailbox); D connects straight to it and still gets channel 2.
    sA.stop();
    sA = svc(nA, admin);
    sA.start();
    mesh.connect(nA, nD);
    await mesh.settle([sA, sB, sC, sD]);
    expect(await roomsOf(d.id)).toEqual([1, 2]);

    // A rotation now covers both channels.
    const rot = await sA.rotateNow();
    expect(rot.ok && rot.value.map((r) => r.roomId)).toEqual([1, 2]);
  });

  it('caps a team at MAX_ROOMS channels', async () => {
    const { admin } = await makeTeam([]);
    for (let i = 2; i <= MAX_ROOMS; i += 1) {
      const r = await admin.createRoom();
      expect(r.ok && r.value.roomId).toBe(i);
    }
    const over = await admin.createRoom();
    expect(!over.ok && over.error.code).toBe('TOO_MANY_ROOMS');
    expect(await roomsOf(admin)).toHaveLength(MAX_ROOMS);
  });
});
