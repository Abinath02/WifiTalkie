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
import type { SyncSession } from '../../core/sync';
import { openNodeSqlDatabase } from '../../data/testing/nodeSqliteAdapter';
import { ChatService } from '../chat';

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

function makeMemorySecretStore(): { map: Map<string, Uint8Array>; store: SecretStore } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    store: {
      async get(key) {
        return map.get(key)?.slice() ?? null;
      },
      async set(key, value) {
        map.set(key, value.slice());
      },
      async delete(key) {
        map.delete(key);
      },
    },
  };
}

async function pumpSessions(a: SyncSession, b: SyncSession): Promise<void> {
  const qA: Uint8Array[] = [];
  const qB: Uint8Array[] = [];
  qB.push(...(await a.start()));
  qA.push(...(await b.start()));

  let guard = 0;
  while ((qA.length > 0 || qB.length > 0) && guard < 1000) {
    guard += 1;
    if (qA.length > 0) {
      const res = await a.receive(qA.shift()!);
      qB.push(...res.out);
    }
    if (qB.length > 0) {
      const res = await b.receive(qB.shift()!);
      qA.push(...res.out);
    }
  }
}

describe('services/chat ChatService (persistence, own-stream safety, and wipe)', () => {
  it('supports sendText, keyset timeline pagination, reopen persistence, and full wipe()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-chat-basic-'));
    const dbPath = path.join(dir, 'chat.db');
    const sec = makeMemorySecretStore();
    let now = 1_700_000_000;
    const clock = { nowSec: () => now };

    const identity = new IdentityService({ store: sec.store, rng: makeRng(0x7001), clock });
    const createChat = () =>
      new ChatService({
        identityService: identity,
        openDatabase: async () => openNodeSqlDatabase(dbPath),
        deleteDatabase: async () => {
          for (const suffix of ['', '-wal', '-shm']) {
            const p = `${dbPath}${suffix}`;
            if (fs.existsSync(p)) {
              fs.rmSync(p, { force: true });
            }
          }
        },
        clock,
        dbName: dbPath,
      });

    try {
      const chat1 = createChat();
      const teamRes = await identity.createTeam('Field Team', 'Alpha');
      expect(teamRes.ok).toBe(true);
      await chat1.markIdentityBornWithDb();

      // Roster: the admin's own cert, keyed by the 16-hex short id the engine's floor uses.
      const members = await chat1.getMembers();
      expect(members.ok).toBe(true);
      if (members.ok) {
        expect(members.value).toHaveLength(1);
        expect(members.value[0]).toMatchObject({ name: 'Alpha', isSelf: true });
        expect(members.value[0].shortIdHex).toMatch(/^[0-9a-f]{16}$/);
      }

      for (let i = 1; i <= 5; i += 1) {
        now += 10;
        const sent = await chat1.sendText(DEFAULT_ROOM_ID, `hello-${i}`);
        expect(sent.ok && sent.value.seq === i).toBe(true);
      }

      // Keyset pagination: 2 + 2 + 1 = 5 newest first
      const p1 = await chat1.timeline(DEFAULT_ROOM_ID, undefined, 2);
      expect(p1.ok && p1.value.messages.map((m) => m.text)).toEqual(['hello-5', 'hello-4']);
      expect(p1.ok && p1.value.nextCursor !== null).toBe(true);

      const p2 = await chat1.timeline(
        DEFAULT_ROOM_ID,
        p1.ok ? (p1.value.nextCursor ?? undefined) : undefined,
        2
      );
      expect(p2.ok && p2.value.messages.map((m) => m.text)).toEqual(['hello-3', 'hello-2']);

      const p3 = await chat1.timeline(
        DEFAULT_ROOM_ID,
        p2.ok ? (p2.value.nextCursor ?? undefined) : undefined,
        2
      );
      expect(p3.ok && p3.value.messages.map((m) => m.text)).toEqual(['hello-1']);
      expect(p3.ok && p3.value.nextCursor).toBeNull();

      await chat1.close();

      // Reopen on same DB file -> state and messages intact
      const chat2 = createChat();
      const state = await chat2.getState();
      expect(state.ok && state.value.ownStreamStatus).toBe('READY');
      expect(state.ok && state.value.streams.length).toBe(1);
      expect(state.ok && state.value.streams[0].head).toBe(5);
      const reopenedPage = await chat2.timeline(DEFAULT_ROOM_ID, undefined, 10);
      expect(reopenedPage.ok && reopenedPage.value.messages.length).toBe(5);

      // Wipe deletes DB file AND wipes IdentityService SecureStore
      await chat2.wipe();
      expect(fs.existsSync(dbPath)).toBe(false);
      expect(sec.map.size).toBe(0);

      const afterWipeState = await chat2.getState();
      expect(afterWipeState.ok && afterWipeState.value.ownStreamStatus).toBe('NO_IDENTITY');
      expect(afterWipeState.ok && afterWipeState.value.streams.length).toBe(0);
      await chat2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('own-stream safety: blocks sendText with OWN_HEAD_UNKNOWN when DB is lost; recovers via peer sync OR explicit override', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-chat-ownhead-'));
    const adminDbPath = path.join(dir, 'admin.db');
    const peerDbPath = path.join(dir, 'peer.db');
    let now = 1_700_000_000;
    const clock = { nowSec: () => now };

    const adminSec = makeMemorySecretStore();
    const peerSec = makeMemorySecretStore();
    const adminId = new IdentityService({ store: adminSec.store, rng: makeRng(0x7002), clock });
    const peerId = new IdentityService({ store: peerSec.store, rng: makeRng(0x7003), clock });

    const deleteFile = (p: string) => {
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${p}${suffix}`)) {
          fs.rmSync(`${p}${suffix}`, { force: true });
        }
      }
    };

    const makeChat = (id: IdentityService, dbPath: string) =>
      new ChatService({
        identityService: id,
        openDatabase: async () => openNodeSqlDatabase(dbPath),
        deleteDatabase: async () => deleteFile(dbPath),
        clock,
        dbName: dbPath,
      });

    try {
      // Onboard admin + peer on same team
      const team = await adminId.createTeam('Safety Team', 'Admin');
      if (!team.ok) {
        throw new Error('createTeam failed');
      }
      expect(peerId.parseInvite(team.value.inviteText).ok).toBe(true);
      expect((await peerId.confirmInvite()).ok).toBe(true);
      const jr = await peerId.createJoinRequest('Peer-1');
      if (!jr.ok) {
        throw new Error('createJoinRequest failed');
      }
      const welcome = await adminId.issueWelcome(jr.value.requestText, MemberRole.MEMBER);
      if (!welcome.ok) {
        throw new Error('issueWelcome failed');
      }
      expect((await peerId.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

      const adminChat = makeChat(adminId, adminDbPath);
      const peerChat = makeChat(peerId, peerDbPath);
      await adminChat.markIdentityBornWithDb();
      await peerChat.markIdentityBornWithDb();

      // Admin sends 3 messages, then syncs with peer so peer holds Admin's seq 1..3
      for (let i = 1; i <= 3; i += 1) {
        now += 5;
        expect((await adminChat.sendText(DEFAULT_ROOM_ID, `before-loss-${i}`)).ok).toBe(true);
      }

      const sAdmin1 = await adminChat.createSyncSession();
      const sPeer1 = await peerChat.createSyncSession();
      if (!sAdmin1.ok || !sPeer1.ok) {
        throw new Error('sync session creation failed');
      }
      await pumpSessions(sAdmin1.value, sPeer1.value);
      expect(sAdmin1.value.phase).toBe('COMPLETE');
      expect(sPeer1.value.phase).toBe('COMPLETE');
      await adminChat.completeSyncSession(sAdmin1.value);
      await peerChat.completeSyncSession(sPeer1.value);

      // Simulate DB loss on Admin while SecureStore keys survive!
      await adminChat.close();
      deleteFile(adminDbPath);

      const adminRecovered = makeChat(adminId, adminDbPath);
      const stateLost = await adminRecovered.getState();
      expect(stateLost.ok && stateLost.value.ownStreamStatus).toBe('OWN_HEAD_UNKNOWN');

      // sendText MUST fail with typed OWN_HEAD_UNKNOWN and write nothing
      const blocked = await adminRecovered.sendText(DEFAULT_ROOM_ID, 'should-be-blocked');
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.error.code).toBe('OWN_HEAD_UNKNOWN');
      }
      const afterBlocked = await adminRecovered.timeline(DEFAULT_ROOM_ID);
      expect(afterBlocked.ok && afterBlocked.value.messages.length).toBe(0);

      // PATH 1: Complete one SyncSession with peer -> recovers seq 1..3 and clears OWN_HEAD_UNKNOWN
      const sAdmin2 = await adminRecovered.createSyncSession();
      const sPeer2 = await peerChat.createSyncSession();
      if (!sAdmin2.ok || !sPeer2.ok) {
        throw new Error('recovery sync session failed');
      }
      await pumpSessions(sAdmin2.value, sPeer2.value);
      expect(sAdmin2.value.phase).toBe('COMPLETE');
      const afterSyncState = await adminRecovered.completeSyncSession(sAdmin2.value);
      expect(afterSyncState.ok && afterSyncState.value.ownStreamStatus).toBe('READY');

      // Next sendText continues cleanly at seq = 4 (NO equivocation at seq 1!)
      now += 5;
      const sentSeq4 = await adminRecovered.sendText(DEFAULT_ROOM_ID, 'after-sync-seq-4');
      expect(sentSeq4.ok && sentSeq4.value.seq === 4).toBe(true);

      // PATH 2: Simulate DB loss again -> explicit user override clears OWN_HEAD_UNKNOWN
      await adminRecovered.close();
      deleteFile(adminDbPath);

      const adminOverride = makeChat(adminId, adminDbPath);
      expect((await adminOverride.getState()).ok).toBe(true);
      const blocked2 = await adminOverride.sendText(DEFAULT_ROOM_ID, 'blocked-again');
      expect(!blocked2.ok && blocked2.error.code === 'OWN_HEAD_UNKNOWN').toBe(true);

      const overridden = await adminOverride.overrideOwnStreamUnknown();
      expect(overridden.ok && overridden.value.ownStreamStatus).toBe('READY');
      now += 5;
      const sentAfterOverride = await adminOverride.sendText(DEFAULT_ROOM_ID, 'override-allowed');
      expect(sentAfterOverride.ok && sentAfterOverride.value.seq === 1).toBe(true);

      await adminOverride.close();
      await peerChat.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
