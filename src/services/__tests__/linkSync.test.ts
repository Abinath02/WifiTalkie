import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { RandomSource } from '../../core/crypto';
import {
  DEFAULT_ROOM_ID,
  IdentityService,
  MemberRole,
  type SecretStore,
} from '../../core/identity';
import { openNodeSqlDatabase } from '../../data/testing/nodeSqliteAdapter';
import { ChatService } from '../chat';
import type { EngineNetActionResult } from '../engine';
import {
  LINK_MAX_MESSAGE_BYTES,
  LinkChannel,
  type LinkChannelListener,
  type LinkChannelValue,
  type LinkLifecycleEvent,
} from '../link';
import {
  LINK_SYNC_ID_BYTES,
  LINK_SYNC_MAX_FRAME,
  LinkSyncService,
  type LinkSyncTransport,
} from '../linkSync';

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

function makeMemorySecretStore(): SecretStore {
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

/** Virtual time: timers only fire when the test advances the clock. */
class VirtualTime {
  public now = 0;
  private seq = 0;
  private timers: { at: number; seq: number; fn: () => void }[] = [];

  public schedule = (fn: () => void, delayMs: number): (() => void) => {
    const t = { at: this.now + Math.max(0, delayMs), seq: (this.seq += 1), fn };
    this.timers.push(t);
    return () => {
      this.timers = this.timers.filter((x) => x !== t);
    };
  };

  public async settle(): Promise<void> {
    for (let i = 0; i < 30; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** Runs every timer due within `ms`, settling async work between timers. */
  public async runFor(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await this.settle();
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > end) {
        break;
      }
      this.timers.shift();
      this.now = next.at;
      next.fn();
    }
    this.now = end;
    await this.settle();
  }
}

/** One side of a fake authenticated link: delivers tagged messages after `latencyMs`. */
class FakeLinkEndpoint implements LinkSyncTransport {
  public peer!: FakeLinkEndpoint;
  public latencyMs = 5;
  public dropLiveCount = 0;
  public readonly sentBodySizes: { channel: LinkChannelValue; size: number }[] = [];
  private readonly channelListeners = new Map<LinkChannelValue, Set<LinkChannelListener>>();
  private readonly lifecycle = new Set<(e: LinkLifecycleEvent) => void>();
  private established = false;

  public constructor(
    private readonly vt: VirtualTime,
    public readonly linkId: string,
    public readonly peerIdHex: string,
    public readonly role: 'initiator' | 'responder'
  ) {}

  public subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void {
    let set = this.channelListeners.get(channel);
    if (!set) {
      set = new Set();
      this.channelListeners.set(channel, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  public subscribeLifecycle(listener: (e: LinkLifecycleEvent) => void): () => void {
    this.lifecycle.add(listener);
    return () => this.lifecycle.delete(listener);
  }

  public getEstablishedLinks() {
    return this.established
      ? [{ linkId: this.linkId, peerIdHex: this.peerIdHex, role: this.role }]
      : [];
  }

  public async sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult> {
    if (linkId !== this.linkId || !this.established) {
      return { ok: false, reason: 'LINK_NOT_FOUND' };
    }
    if (body.byteLength > LINK_MAX_MESSAGE_BYTES) {
      return { ok: false, reason: 'MESSAGE_TOO_LARGE' };
    }
    this.sentBodySizes.push({ channel, size: body.byteLength });
    if (channel === LinkChannel.LIVE && this.dropLiveCount > 0) {
      this.dropLiveCount -= 1;
      return { ok: true }; // lost on the wire
    }
    const copy = body.slice();
    this.vt.schedule(() => this.peer.deliver(channel, copy), this.latencyMs);
    return { ok: true };
  }

  public setEstablished(up: boolean): void {
    this.established = up;
    const event: LinkLifecycleEvent = up
      ? { type: 'established', linkId: this.linkId, peerIdHex: this.peerIdHex, role: this.role }
      : { type: 'closed', linkId: this.linkId, peerIdHex: this.peerIdHex, reason: 'TEST' };
    for (const l of this.lifecycle) {
      l(event);
    }
  }

  private deliver(channel: LinkChannelValue, body: Uint8Array): void {
    if (!this.established) {
      return;
    }
    for (const l of this.channelListeners.get(channel) ?? []) {
      l(this.linkId, body, this.peerIdHex);
    }
  }
}

interface Pair {
  vt: VirtualTime;
  adminChat: ChatService;
  memberChat: ChatService;
  epA: FakeLinkEndpoint;
  epB: FakeLinkEndpoint;
  syncA: LinkSyncService;
  syncB: LinkSyncService;
  pttLog: { side: 'A' | 'B'; action: 'down' | 'up'; atMs: number }[];
  memberCertBytes: Uint8Array;
  advanceSec: () => void;
  cleanup: () => Promise<void>;
}

async function makePair(prefix: string): Promise<Pair> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let nowSec = 1_700_000_000;
  const clock = { nowSec: () => nowSec };
  const adminId = new IdentityService({
    store: makeMemorySecretStore(),
    rng: makeRng(0x9001),
    clock,
  });
  const memberId = new IdentityService({
    store: makeMemorySecretStore(),
    rng: makeRng(0x9002),
    clock,
  });

  const team = await adminId.createTeam('Link Team', 'Admin');
  if (!team.ok) {
    throw new Error('createTeam failed');
  }
  expect(memberId.parseInvite(team.value.inviteText).ok).toBe(true);
  expect((await memberId.confirmInvite()).ok).toBe(true);
  const jr = await memberId.createJoinRequest('Member');
  if (!jr.ok) {
    throw new Error('createJoinRequest failed');
  }
  const welcome = await adminId.issueWelcome(jr.value.requestText, MemberRole.MEMBER);
  if (!welcome.ok) {
    throw new Error('issueWelcome failed');
  }
  expect((await memberId.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

  const makeChat = (id: IdentityService, name: string) => {
    const dbPath = path.join(dir, `${name}.db`);
    return new ChatService({
      identityService: id,
      openDatabase: async () => openNodeSqlDatabase(dbPath),
      deleteDatabase: async () => undefined,
      clock,
      dbName: dbPath,
    });
  };
  const adminChat = makeChat(adminId, 'admin');
  const memberChat = makeChat(memberId, 'member');
  await adminChat.markIdentityBornWithDb();
  await memberChat.markIdentityBornWithDb();

  const vt = new VirtualTime();
  const epA = new FakeLinkEndpoint(vt, 'link-a', 'bb'.repeat(32), 'initiator');
  const epB = new FakeLinkEndpoint(vt, 'link-b', 'aa'.repeat(32), 'responder');
  epA.peer = epB;
  epB.peer = epA;

  const pttLog: Pair['pttLog'] = [];
  const ptt = (side: 'A' | 'B') => ({
    down: async () => {
      pttLog.push({ side, action: 'down', atMs: vt.now });
      return { ok: true } as const;
    },
    up: async () => {
      pttLog.push({ side, action: 'up', atMs: vt.now });
      return { ok: true } as const;
    },
  });
  const syncA = new LinkSyncService({
    link: epA,
    chat: adminChat,
    ptt: ptt('A'),
    nowMs: () => vt.now,
    schedule: vt.schedule,
  });
  const syncB = new LinkSyncService({
    link: epB,
    chat: memberChat,
    ptt: ptt('B'),
    nowMs: () => vt.now,
    schedule: vt.schedule,
  });
  syncA.start();
  syncB.start();

  const memberCert = await memberId.getOwnCertBytes();
  if (!memberCert.ok || memberCert.value === null) {
    throw new Error('member cert missing');
  }

  return {
    vt,
    adminChat,
    memberChat,
    memberCertBytes: memberCert.value,
    epA,
    epB,
    syncA,
    syncB,
    pttLog,
    advanceSec: () => {
      nowSec += 1;
    },
    cleanup: async () => {
      syncA.stop();
      syncB.stop();
      await adminChat.close();
      await memberChat.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function texts(chat: ChatService): Promise<string[]> {
  const page = await chat.timeline(DEFAULT_ROOM_ID, undefined, 500);
  if (!page.ok) {
    throw new Error('timeline failed');
  }
  return page.value.messages.map((m) => m.text).sort();
}

function connect(p: Pair): void {
  p.epB.setEstablished(true);
  p.epA.setEstablished(true);
}

describe('services/linkSync LinkSyncService (chat sync over the link)', () => {
  it('stores the handshake-verified peer cert so the roster names a member who never chatted', async () => {
    const p = await makePair('wt-linksync-cert-');
    try {
      const before = await p.adminChat.getMembers();
      expect(before.ok && before.value.map((m) => m.name)).toEqual(['Admin']);

      const certFor = jest.fn((_peerIdHex: string) => p.memberCertBytes);
      Object.assign(p.epA, { getPeerCertBytes: certFor });
      connect(p);
      await p.vt.runFor(1_000);

      expect(certFor).toHaveBeenCalledWith('bb'.repeat(32));
      const after = await p.adminChat.getMembers();
      expect(after.ok && after.value.map((m) => m.name).sort()).toEqual(['Admin', 'Member']);
    } finally {
      await p.cleanup();
    }
  });

  it('admin revoke (ADR-035): roster drops the member, link layer gets it, sync spreads it', async () => {
    const p = await makePair('wt-linksync-revoke-');
    try {
      const applied: number[] = [];
      Object.assign(p.epA, {
        applyRevocations: jest.fn(async (revs: readonly Uint8Array[]) => {
          applied.push(revs.length);
          return 0;
        }),
      });
      // Re-start so the sync service sees the new optional transport method.
      p.syncA.stop();
      p.syncA.start();
      connect(p);
      await p.vt.runFor(1_000);

      const members = await p.memberChat.getMembers();
      const self = members.ok ? members.value.find((m) => m.isSelf) : undefined;
      if (!self) {
        throw new Error('member self row missing');
      }
      expect((await p.memberChat.revokeMember(self.peerIdHex)).ok).toBe(false); // not admin

      const res = await p.adminChat.revokeMember(self.peerIdHex);
      expect(res.ok && res.value).toBe(true);
      await p.vt.runFor(1_000);

      const after = await p.adminChat.getMembers();
      expect(after.ok && after.value.map((m) => m.name)).toEqual(['Admin']);
      expect(applied).toContain(1);
      // The re-sync carried the revocation to the other side of the link.
      expect(await p.memberChat.getRevocationBytes()).toHaveLength(1);
      // Idempotent: a second revoke changes nothing.
      const again = await p.adminChat.revokeMember(self.peerIdHex);
      expect(again.ok && again.value).toBe(false);
    } finally {
      await p.cleanup();
    }
  });

  it('offline catch-up on connect, then live push with ACK latency', async () => {
    const p = await makePair('wt-linksync-basic-');
    try {
      // Both phones write while apart.
      for (let i = 1; i <= 3; i += 1) {
        p.advanceSec();
        expect((await p.adminChat.sendText(DEFAULT_ROOM_ID, `admin-${i}`)).ok).toBe(true);
      }
      for (let i = 1; i <= 2; i += 1) {
        p.advanceSec();
        expect((await p.memberChat.sendText(DEFAULT_ROOM_ID, `member-${i}`)).ok).toBe(true);
      }

      connect(p);
      await p.vt.runFor(1_000);

      const expected = ['admin-1', 'admin-2', 'admin-3', 'member-1', 'member-2'];
      expect(await texts(p.adminChat)).toEqual(expected);
      expect(await texts(p.memberChat)).toEqual(expected);

      const a = p.syncA.getPublicState().links[0];
      const b = p.syncB.getPublicState().links[0];
      expect(a.lastFinished?.outcome).toBe('COMPLETE');
      expect(b.lastFinished?.outcome).toBe('COMPLETE');
      expect(a.lastFinished?.syncId).toBe(1);
      expect(b.lastFinished?.syncId).toBe(1);
      expect(a.lastFinished?.entriesStored).toBe(2);
      expect(b.lastFinished?.entriesStored).toBe(3);
      expect(a.current).toBeNull();

      // Live push: arrives without another sync run, and the sender gets an ACK.
      p.advanceSec();
      expect((await p.adminChat.sendText(DEFAULT_ROOM_ID, 'live-1')).ok).toBe(true);
      p.advanceSec();
      expect((await p.memberChat.sendText(DEFAULT_ROOM_ID, 'live-2')).ok).toBe(true);
      await p.vt.runFor(500);

      expect(await texts(p.memberChat)).toContain('live-1');
      expect(await texts(p.adminChat)).toContain('live-2');
      const a2 = p.syncA.getPublicState().links[0];
      const b2 = p.syncB.getPublicState().links[0];
      expect(a2.liveTx).toBe(1);
      expect(b2.liveRx).toBe(1);
      expect(b2.liveStored).toBe(1);
      expect(a2.ackRtt.count).toBe(1);
      expect(a2.ackRtt.lastMs).toBe(10); // 5 ms each way on the fake link
      expect(b2.ackRtt.count).toBe(1);
      expect(a2.syncRunsStarted).toBe(1);
    } finally {
      await p.cleanup();
    }
  });

  it('lost live frame -> receiver detects the gap and a resync fills it', async () => {
    const p = await makePair('wt-linksync-gap-');
    try {
      connect(p);
      await p.vt.runFor(500);

      // Member (responder) sends 3 live messages; the first one is lost on the wire.
      p.epB.dropLiveCount = 1;
      for (let i = 1; i <= 3; i += 1) {
        p.advanceSec();
        expect((await p.memberChat.sendText(DEFAULT_ROOM_ID, `m-${i}`)).ok).toBe(true);
      }
      await p.vt.runFor(1_000);

      expect(await texts(p.adminChat)).toEqual(['m-1', 'm-2', 'm-3']);
      const a = p.syncA.getPublicState().links[0];
      expect(a.syncRunsStarted).toBeGreaterThanOrEqual(2); // initial + gap resync
      expect(a.lastFinished?.outcome).toBe('COMPLETE');
      expect(p.syncA.getPublicState().lastError).toBeNull();
    } finally {
      await p.cleanup();
    }
  });

  it('large catch-up uses near-64 KiB frames that fit the native message cap', async () => {
    const p = await makePair('wt-linksync-big-');
    try {
      const big = 'x'.repeat(4_000);
      for (let i = 0; i < 40; i += 1) {
        p.advanceSec();
        expect((await p.adminChat.sendText(DEFAULT_ROOM_ID, `${i}-${big}`)).ok).toBe(true);
      }
      connect(p);
      await p.vt.runFor(2_000);

      expect((await texts(p.memberChat)).length).toBe(40);
      const syncBodies = p.epA.sentBodySizes.filter((s) => s.channel === LinkChannel.SYNC);
      const maxBody = Math.max(...syncBodies.map((s) => s.size));
      expect(maxBody).toBeLessThanOrEqual(LINK_MAX_MESSAGE_BYTES);
      expect(maxBody - LINK_SYNC_ID_BYTES).toBeLessThanOrEqual(LINK_SYNC_MAX_FRAME);
      expect(maxBody).toBeGreaterThan(60_000); // really exercised the 64 KiB path
      expect(p.syncB.getPublicState().links[0].lastFinished?.entriesStored).toBe(40);
    } finally {
      await p.cleanup();
    }
  });

  it('reconnect runs a fresh sync that only moves the delta', async () => {
    const p = await makePair('wt-linksync-reconnect-');
    try {
      connect(p);
      await p.vt.runFor(500);
      p.epA.setEstablished(false);
      p.epB.setEstablished(false);
      expect(p.syncA.getPublicState().links).toHaveLength(0);

      for (let i = 1; i <= 4; i += 1) {
        p.advanceSec();
        expect((await p.adminChat.sendText(DEFAULT_ROOM_ID, `offline-${i}`)).ok).toBe(true);
      }
      connect(p);
      await p.vt.runFor(1_000);

      expect((await texts(p.memberChat)).length).toBe(4);
      expect(p.syncB.getPublicState().links[0].lastFinished?.entriesStored).toBe(4);
    } finally {
      await p.cleanup();
    }
  });

  it('fire-at-T presses PTT on both phones at the same virtual time', async () => {
    const p = await makePair('wt-linksync-fire-');
    try {
      p.epA.latencyMs = 30;
      p.epB.latencyMs = 30;
      connect(p);
      await p.vt.runFor(2_000);

      const startMs = p.vt.now;
      const firePromise = p.syncA.fireAtT('link-a', 1_500, 800, 3);
      await p.vt.runFor(5_000);
      const res = await firePromise;

      expect(res).not.toBeNull();
      expect(res?.rttMs).toBe(60);
      const downs = p.pttLog.filter((x) => x.action === 'down');
      const ups = p.pttLog.filter((x) => x.action === 'up');
      expect(downs.map((d) => d.side).sort()).toEqual(['A', 'B']);
      expect(ups).toHaveLength(2);
      const downA = downs.find((d) => d.side === 'A')!.atMs;
      const downB = downs.find((d) => d.side === 'B')!.atMs;
      expect(Math.abs(downA - downB)).toBe(0);
      expect(downA - startMs).toBe(3 * 60 + 1_500); // 3 pings, then lead
      expect(p.syncB.getPublicState().lastFire?.role).toBe('follower');
    } finally {
      await p.cleanup();
    }
  });
});
