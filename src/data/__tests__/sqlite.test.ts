import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { base64UrlEncode, ed25519Verify, type RandomSource } from '../../core/crypto';
import { MemberDirectory, type SignatureVerifier } from '../../core/directory';
import {
  DEFAULT_ROOM_ID,
  IDENTITY_STORAGE_KEYS,
  IdentityService,
  MemberRole,
  generateDeviceIdentity,
  generateTeamRoot,
  issueCert,
  issueRevocation,
  type MemberCert,
  type RevocationRecord,
  type SecretStore,
} from '../../core/identity';
import { EntryKind, InMemoryStore, LogWriter } from '../../core/log';
import { bytesEqual, bytesToHex } from '../../core/protocol';
import {
  CURRENT_SCHEMA_VERSION,
  SqliteDirectoryStorage,
  SqliteLogStore,
  SqliteMetaStorage,
  migrateDatabase,
} from '../index';
import { runLogStoreContract } from '../testing/logStoreContract';
import { openNodeSqlDatabase } from '../testing/nodeSqliteAdapter';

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

function makeTempDbPath(prefix: string): { dir: string; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wt-sql-${prefix}-`));
  const file = path.join(dir, 'test.db');
  return {
    dir,
    file,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore Windows transient unlink errors in temp cleanup.
      }
    },
  };
}

// 1. Run the shared LogStore contract against InMemoryStore
runLogStoreContract('InMemoryStore', async () => ({
  store: new InMemoryStore(),
}));

// 2. Run the EXACT SAME shared LogStore contract against SqliteLogStore (file-backed node:sqlite)
runLogStoreContract('SqliteLogStore (node:sqlite)', async () => {
  const tmp = makeTempDbPath('contract');
  let failOnInsertIdx = -1;
  let insertsInBatch = 0;

  let db = openNodeSqlDatabase(tmp.file, {
    onRun(sql) {
      if (failOnInsertIdx > 0 && sql.trimStart().startsWith('INSERT INTO entries')) {
        insertsInBatch += 1;
        if (insertsInBatch === failOnInsertIdx) {
          failOnInsertIdx = -1;
          throw new Error('Injected mid-batch failure');
        }
      }
    },
  });
  const mig = await migrateDatabase(db);
  if (!mig.ok) {
    throw new Error(`Migration failed: ${mig.reason}`);
  }
  const store = new SqliteLogStore(db);

  return {
    store,
    failMidBatchOnNextPut: () => {
      insertsInBatch = 0;
      failOnInsertIdx = 3; // fail on 3rd entry insert mid-batch
    },
    reopen: async () => {
      await db.close();
      db = openNodeSqlDatabase(tmp.file);
      const remig = await migrateDatabase(db);
      if (!remig.ok) {
        throw new Error(`Reopen migration failed: ${remig.reason}`);
      }
      return new SqliteLogStore(db);
    },
    cleanup: async () => {
      await db.close();
      tmp.cleanup();
    },
  };
});

describe('SQLite migrations, directory persistence, and DB hygiene', () => {
  it('migrations: fresh create sets user_version=1, reopen is a no-op, newer version is refused with zero writes', async () => {
    const tmp = makeTempDbPath('mig');
    try {
      // Fresh create
      const db1 = openNodeSqlDatabase(tmp.file);
      const m1 = await migrateDatabase(db1);
      expect(m1).toEqual({
        ok: true,
        fromVersion: 0,
        toVersion: CURRENT_SCHEMA_VERSION,
        appliedCount: 1,
      });
      const meta1 = new SqliteMetaStorage(db1);
      await meta1.set('probe', 'v1-data');
      await db1.close();

      // Reopen existing v1 DB -> no migrations applied, data preserved
      const db2 = openNodeSqlDatabase(tmp.file);
      const m2 = await migrateDatabase(db2);
      expect(m2).toEqual({
        ok: true,
        fromVersion: CURRENT_SCHEMA_VERSION,
        toVersion: CURRENT_SCHEMA_VERSION,
        appliedCount: 0,
      });
      const meta2 = new SqliteMetaStorage(db2);
      expect(await meta2.get('probe')).toBe('v1-data');
      await db2.close();

      // Newer schema version (e.g., user_version = 99) -> refused with SCHEMA_TOO_NEW and ZERO writes
      const tmpFuture = makeTempDbPath('future');
      try {
        const futureDb = openNodeSqlDatabase(tmpFuture.file);
        await futureDb.exec('CREATE TABLE future_only (id INTEGER PRIMARY KEY);');
        await futureDb.exec('PRAGMA user_version = 99;');
        await futureDb.close();

        const bytesBefore = fs.readFileSync(tmpFuture.file);
        const probeDb = openNodeSqlDatabase(tmpFuture.file);
        const mFuture = await migrateDatabase(probeDb);
        expect(mFuture).toEqual({
          ok: false,
          reason: 'SCHEMA_TOO_NEW',
          foundVersion: 99,
          maxSupportedVersion: CURRENT_SCHEMA_VERSION,
        });
        // Confirm our v1 tables were NOT created
        const tables = await probeDb.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table'"
        );
        expect(tables.map((t) => t.name)).toEqual(['future_only']);
        await probeDb.close();

        const bytesAfter = fs.readFileSync(tmpFuture.file);
        expect(bytesEqual(bytesBefore, bytesAfter)).toBe(true);
      } finally {
        tmpFuture.cleanup();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('SqliteDirectoryStorage persists certs/revocations, deletes cert on revocation, and reloads via loadTrusted with 0 sig checks', async () => {
    const tmp = makeTempDbPath('dir');
    try {
      const rng = makeRng(0x6001);
      const root = generateTeamRoot(rng);
      const alice = generateDeviceIdentity(rng);
      const bob = generateDeviceIdentity(rng);

      const aliceCert = issueCert(
        {
          teamId: root.teamId,
          signingPub: alice.signingPublicKey,
          agreementPub: alice.agreementPublicKey,
          role: MemberRole.MEMBER,
          issuedAt: 1000,
          notAfter: 0,
          name: 'Alice',
        },
        root.privateKey
      );
      const bobCert = issueCert(
        {
          teamId: root.teamId,
          signingPub: bob.signingPublicKey,
          agreementPub: bob.agreementPublicKey,
          role: MemberRole.SUPERVISOR,
          issuedAt: 1005,
          notAfter: 0,
          name: 'Bob',
        },
        root.privateKey
      );
      const bobRev = issueRevocation(
        { teamId: root.teamId, revokedPeerId: bob.peerId, revSeq: 1, issuedAt: 1200 },
        root.privateKey
      );

      const db1 = openNodeSqlDatabase(tmp.file);
      await migrateDatabase(db1);
      const dirStore1 = new SqliteDirectoryStorage(db1);

      const dir1 = new MemberDirectory(root.publicKey);
      dir1.addCert(aliceCert, 2000);
      dir1.addCert(bobCert, 2000);
      await dirStore1.persistFromDirectory(dir1);

      // Revoke Bob -> persists revocation and deletes Bob's cert atomically
      dir1.addRevocation(bobRev);
      await dirStore1.persistFromDirectory(dir1);
      await db1.close();

      // Reopen DB and hydrate a fresh MemberDirectory with a counting verifier -> 0 Ed25519 calls!
      let verifyCalls = 0;
      const countingVerifier: SignatureVerifier = {
        verify(sig, msg, pub) {
          verifyCalls += 1;
          return ed25519Verify(sig, msg, pub);
        },
      };
      const db2 = openNodeSqlDatabase(tmp.file);
      await migrateDatabase(db2);
      const dirStore2 = new SqliteDirectoryStorage(db2);
      const dir2 = new MemberDirectory(root.publicKey, { verifier: countingVerifier });
      await dirStore2.hydrateDirectory(dir2);

      expect(verifyCalls).toBe(0);
      expect(dir2.getCert(alice.peerId)?.name).toBe('Alice');
      expect(dir2.getCert(bob.peerId)).toBeNull();
      expect(dir2.isRevoked(bob.peerId)).toBe(true);
      expect(dir2.summary()).toEqual(dir1.summary());

      await db2.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('certs and revocations key by full 32-byte peerId: two peers with identical first 8 bytes are both stored and retrievable', async () => {
    const tmp = makeTempDbPath('prefix');
    try {
      const rng = makeRng(0x6009);
      const root = generateTeamRoot(rng);
      const db = openNodeSqlDatabase(tmp.file);
      await migrateDatabase(db);
      const dirStore = new SqliteDirectoryStorage(db);

      const peerA = new Uint8Array(32).fill(0xaa);
      const peerB = new Uint8Array(32).fill(0xaa);
      peerB[8] = 0xbb; // identical first 8 bytes, differs at byte 8

      const makeFakeCert = (
        peerId: Uint8Array,
        name: string
      ): { cert: MemberCert; raw: Uint8Array } => {
        const raw = new Uint8Array(180);
        raw.set(peerId, 0);
        const cert: MemberCert = {
          version: 1,
          teamId: root.teamId,
          signingPub: rng.bytes(32),
          agreementPub: rng.bytes(32),
          role: MemberRole.MEMBER,
          issuedAt: 1000,
          notAfter: 0,
          name,
          peerId,
          senderShortId: peerId.slice(0, 8),
          signature: rng.bytes(64),
        };
        return { cert, raw };
      };

      const cA = makeFakeCert(peerA, 'PeerA');
      const cB = makeFakeCert(peerB, 'PeerB');
      expect(await dirStore.saveCert(cA.cert, cA.raw)).toBe(true);
      expect(await dirStore.saveCert(cB.cert, cB.raw)).toBe(true);

      const loadedCerts = await dirStore.loadAll();
      expect(loadedCerts.certs.length).toBe(2);
      expect(loadedCerts.certs.some((b) => bytesEqual(b, cA.raw))).toBe(true);
      expect(loadedCerts.certs.some((b) => bytesEqual(b, cB.raw))).toBe(true);

      // Same check for revocations: two revoked peers sharing identical first 8 bytes
      const revPeerA = new Uint8Array(32).fill(0xcc);
      const revPeerB = new Uint8Array(32).fill(0xcc);
      revPeerB[8] = 0xdd;
      const revRawA = new Uint8Array(137).fill(0x11);
      const revRawB = new Uint8Array(137).fill(0x22);
      const rA: RevocationRecord = {
        version: 1,
        teamId: root.teamId,
        revokedPeerId: revPeerA,
        revSeq: 1,
        issuedAt: 1100,
        signature: rng.bytes(64),
      };
      const rB: RevocationRecord = {
        version: 1,
        teamId: root.teamId,
        revokedPeerId: revPeerB,
        revSeq: 1,
        issuedAt: 1100,
        signature: rng.bytes(64),
      };
      expect(await dirStore.saveRevocation(rA, revRawA)).toBe(true);
      expect(await dirStore.saveRevocation(rB, revRawB)).toBe(true);

      const loadedAll = await dirStore.loadAll();
      expect(loadedAll.revocations.length).toBe(2);
      expect(loadedAll.revocations.some((b) => bytesEqual(b, revRawA))).toBe(true);
      expect(loadedAll.revocations.some((b) => bytesEqual(b, revRawB))).toBe(true);

      await db.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('DB hygiene: after full identity + chat flow, NO seed, key, passphrase, or recovery code bytes exist in ANY SQLite row/blob', async () => {
    const tmp = makeTempDbPath('hygiene');
    try {
      const memSecretMap = new Map<string, Uint8Array>();
      const secretStore: SecretStore = {
        async get(key) {
          return memSecretMap.get(key)?.slice() ?? null;
        },
        async set(key, value) {
          memSecretMap.set(key, value.slice());
        },
        async delete(key) {
          memSecretMap.delete(key);
        },
      };

      const rng = makeRng(0x6002);
      const clock = { nowSec: () => 1_700_000_000 };
      const identityService = new IdentityService({ store: secretStore, rng, clock });

      // Full identity flow: create team + export both backup types
      const teamRes = await identityService.createTeam('Hygiene Team', 'Cmdr-1');
      expect(teamRes.ok).toBe(true);
      const passphrase = 'top-secret-passphrase-12345';
      const passBackup = await identityService.exportRootBackup({
        kind: 'passphrase',
        passphrase,
        params: { log2N: 8, r: 4, p: 1 },
      });
      expect(passBackup.ok).toBe(true);
      const rcBackup = await identityService.exportRootBackup({ kind: 'recoveryCode' });
      expect(rcBackup.ok && rcBackup.value.recoveryCode !== undefined).toBe(true);
      const recoveryCodeText = rcBackup.ok ? (rcBackup.value.recoveryCode ?? '') : '';

      // Full chat + directory persistence flow
      const db = openNodeSqlDatabase(tmp.file);
      await migrateDatabase(db);
      const logStore = new SqliteLogStore(db);
      const dirStorage = new SqliteDirectoryStorage(db);
      const meta = new SqliteMetaStorage(db);
      await meta.setOwnStreamOk(true);

      const devRes = await identityService.ensureDeviceIdentity();
      const rootPubRes = await identityService.getPinnedRootPub();
      const ownCertRes = await identityService.getOwnCertBytes();
      if (
        !devRes.ok ||
        !rootPubRes.ok ||
        !rootPubRes.value ||
        !ownCertRes.ok ||
        !ownCertRes.value
      ) {
        throw new Error('Identity setup failed');
      }

      const dir = new MemberDirectory(rootPubRes.value);
      dir.addCert(ownCertRes.value, clock.nowSec());
      await dirStorage.persistFromDirectory(dir);

      const writer = new LogWriter(logStore, devRes.value);
      for (let i = 0; i < 10; i += 1) {
        await writer.appendLocal(
          DEFAULT_ROOM_ID,
          EntryKind.CHAT_TEXT,
          `radio-check-${i}`,
          1_700_000_000 + i
        );
      }

      // Collect EVERY secret byte sequence from SecureStore + room key
      const secretBlobs: Uint8Array[] = [];
      for (const key of [
        IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED,
        IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED,
        IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED,
      ]) {
        const raw = memSecretMap.get(key);
        if (raw && raw.byteLength > 1) {
          secretBlobs.push(raw.slice(1)); // raw 32-byte seed
        }
      }
      const roomKeyRes = await identityService.getRoomKey(DEFAULT_ROOM_ID, 1);
      if (roomKeyRes.ok && roomKeyRes.value) {
        secretBlobs.push(roomKeyRes.value.key);
      }
      expect(secretBlobs.length).toBe(4);

      const secretStrings = [
        passphrase,
        recoveryCodeText,
        recoveryCodeText.replace(/-/g, ''),
        ...secretBlobs.map((b) => bytesToHex(b).toLowerCase()),
        ...secretBlobs.map((b) => base64UrlEncode(b)),
      ];

      // Scan EVERY row and EVERY column of EVERY table in the SQLite database
      const tables = await db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      );
      expect(tables.length).toBe(6);

      const containsSubarray = (haystack: Uint8Array, needle: Uint8Array): boolean => {
        if (needle.byteLength === 0 || needle.byteLength > haystack.byteLength) {
          return false;
        }
        outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i += 1) {
          for (let j = 0; j < needle.byteLength; j += 1) {
            if (haystack[i + j] !== needle[j]) {
              continue outer;
            }
          }
          return true;
        }
        return false;
      };

      for (const { name } of tables) {
        const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${name}`);
        for (const row of rows) {
          for (const val of Object.values(row)) {
            if (val instanceof Uint8Array) {
              for (const secret of secretBlobs) {
                expect(containsSubarray(val, secret)).toBe(false);
              }
              const asHex = bytesToHex(val).toLowerCase();
              for (const s of secretStrings) {
                expect(asHex).not.toContain(s.toLowerCase());
              }
            } else if (typeof val === 'string') {
              const lower = val.toLowerCase();
              for (const s of secretStrings) {
                expect(lower).not.toContain(s.toLowerCase());
              }
            }
          }
        }
      }

      await db.close();
    } finally {
      tmp.cleanup();
    }
  });
});
