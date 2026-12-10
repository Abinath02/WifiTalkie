import {
  DOMAIN_LABELS,
  base64UrlEncode,
  ed25519SignWithDomain,
  type RandomSource,
} from '../../crypto';
import { addLogSink, type LogEntry } from '../../logger';
import { bytesToHex } from '../../protocol';
import {
  DEFAULT_ROOM_EPOCH,
  DEFAULT_ROOM_ID,
  IDENTITY_STORAGE_KEYS,
  IdentityService,
  MemberRole,
  decodeJoinRequest,
  decodeWelcomeText,
  encodeJoinRequestText,
  encodeWelcome,
  encodeWelcomeText,
  generateDeviceIdentity,
  openKeyGrant,
  verifyCert,
  type Clock,
  type SecretStore,
} from '../index';

function createDeterministicRng(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state = state >>> 0;
        out[i] = state & 0xff;
      }
      return out;
    },
  };
}

class InMemorySecretStore implements SecretStore {
  public readonly map = new Map<string, Uint8Array>();
  public readonly throwingKeys = new Set<string>();

  public async get(key: string): Promise<Uint8Array | null> {
    if (this.throwingKeys.has(key)) {
      throw new Error('Simulated Keystore decryption failure');
    }
    const found = this.map.get(key);
    return found ? found.slice() : null;
  }

  public async set(key: string, value: Uint8Array): Promise<void> {
    this.map.set(key, value.slice());
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

function createClock(startSec = 1700000000): Clock & { advance(sec: number): void } {
  let now = startSec;
  return {
    nowSec: () => now,
    advance(sec: number) {
      now += sec;
    },
  };
}

describe('core/identity/service (IdentityService end-to-end, negative, and hygiene)', () => {
  it('runs full two-device onboarding flow and shares matching room key and verified cert', async () => {
    const adminStore = new InMemorySecretStore();
    const memberStore = new InMemorySecretStore();
    const clock = createClock(1700001000);

    const admin = new IdentityService({
      store: adminStore,
      rng: createDeterministicRng(0x1001),
      clock,
    });
    const member = new IdentityService({
      store: memberStore,
      rng: createDeterministicRng(0x2002),
      clock,
    });

    // 1. Admin creates team
    const teamRes = await admin.createTeam('Bravo Squad', 'Cmdr-1');
    expect(teamRes.ok).toBe(true);
    if (!teamRes.ok) {
      throw new Error(teamRes.error.message);
    }
    expect(teamRes.value.inviteText.startsWith('WTINV1:')).toBe(true);
    expect(teamRes.value.invite.fingerprint).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){5}$/);

    // Seeds stored under separate keys
    expect(adminStore.map.has(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED)).toBe(true);
    expect(adminStore.map.has(IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED)).toBe(true);
    expect(adminStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED)).toBe(true);

    const adminState = await admin.getPublicState();
    expect(adminState.ok).toBe(true);
    if (adminState.ok) {
      expect(adminState.value.status).toBe('admin');
      expect(adminState.value.role).toBe(MemberRole.ADMIN);
      expect(adminState.value.name).toBe('Cmdr-1');
      expect(adminState.value.rooms).toEqual([
        { roomId: DEFAULT_ROOM_ID, epoch: DEFAULT_ROOM_EPOCH },
      ]);
    }

    // 2. Member parses invite -> nothing is pinned yet
    const preview = member.parseInvite(teamRes.value.inviteText);
    expect(preview.ok).toBe(true);
    if (!preview.ok) {
      throw new Error(preview.error.message);
    }
    expect(preview.value.teamName).toBe('Bravo Squad');
    expect(preview.value.fingerprint).toBe(teamRes.value.invite.fingerprint);
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_PINNED)).toBe(false);

    // 3. Member confirms invite -> rootPub is pinned
    const confirmed = await member.confirmInvite();
    expect(confirmed.ok).toBe(true);
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_PINNED)).toBe(true);

    // 4. Member generates JoinRequest
    const reqRes = await member.createJoinRequest('Field-2');
    expect(reqRes.ok).toBe(true);
    if (!reqRes.ok) {
      throw new Error(reqRes.error.message);
    }
    expect(reqRes.value.requestText.startsWith('WTREQ1:')).toBe(true);

    // 5. Admin issues WelcomeBundle
    const welcomeRes = await admin.issueWelcome(reqRes.value.requestText, MemberRole.SUPERVISOR);
    expect(welcomeRes.ok).toBe(true);
    if (!welcomeRes.ok) {
      throw new Error(welcomeRes.error.message);
    }
    expect(welcomeRes.value.welcomeText.startsWith('WTWEL1:')).toBe(true);

    // 6. Member accepts WelcomeBundle
    const acceptRes = await member.acceptWelcome(welcomeRes.value.welcomeText);
    expect(acceptRes.ok).toBe(true);
    if (acceptRes.ok) {
      expect(acceptRes.value.status).toBe('member');
      expect(acceptRes.value.role).toBe(MemberRole.SUPERVISOR);
      expect(acceptRes.value.name).toBe('Field-2');
      expect(acceptRes.value.fingerprint).toBe(teamRes.value.invite.fingerprint);
      expect(acceptRes.value.rooms).toEqual([
        { roomId: DEFAULT_ROOM_ID, epoch: DEFAULT_ROOM_EPOCH },
      ]);
    }

    // 7. Verify both hold identical room key and member cert verifies against pinned root
    const adminKey = await admin.getRoomKey(DEFAULT_ROOM_ID, DEFAULT_ROOM_EPOCH);
    const memberKey = await member.getRoomKey(DEFAULT_ROOM_ID, DEFAULT_ROOM_EPOCH);
    expect(adminKey.ok && memberKey.ok).toBe(true);
    if (adminKey.ok && memberKey.ok && adminKey.value && memberKey.value) {
      expect(bytesToHex(memberKey.value.key)).toBe(bytesToHex(adminKey.value.key));
    }

    const memberCertRes = await member.getOwnCertBytes();
    const pinnedRootRes = await member.getPinnedRootPub();
    expect(memberCertRes.ok && pinnedRootRes.ok).toBe(true);
    if (memberCertRes.ok && pinnedRootRes.ok && memberCertRes.value && pinnedRootRes.value) {
      const verified = verifyCert(memberCertRes.value, pinnedRootRes.value, clock.nowSec());
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.cert.name).toBe('Field-2');
        expect(verified.cert.role).toBe(MemberRole.SUPERVISOR);
        expect(verified.cert.notAfter).toBe(0);
      }
    }

    // 8. Admin backup export/import roundtrip (tiny params for unit test speed)
    const exported = await admin.exportRootBackup({
      kind: 'passphrase',
      passphrase: 'field-admin-passphrase-99',
      params: { log2N: 10, r: 8, p: 1 },
    });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      // Simulate losing root seed while keeping pinned team, then restoring from backup
      await adminStore.delete(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED);
      const stateWithoutRoot = await admin.getPublicState();
      expect(stateWithoutRoot.ok && stateWithoutRoot.value.status).toBe('member');

      const restored = await admin.importRootBackup(
        exported.value.file,
        'field-admin-passphrase-99'
      );
      expect(restored.ok).toBe(true);
      const stateRestored = await admin.getPublicState();
      expect(stateRestored.ok && stateRestored.value.status).toBe('admin');
    }

    // 9. Wipe clears everything
    await member.wipe();
    expect(memberStore.map.size).toBe(0);
    const afterWipe = await member.getPublicState();
    expect(afterWipe.ok && afterWipe.value.status).toBe('none');
  });

  it('rejects wrong rootPub pinned, tampered join request, forged victim PoP, welcome for another device, and non-admin issueWelcome', async () => {
    const clock = createClock();
    const adminA = new IdentityService({
      store: new InMemorySecretStore(),
      rng: createDeterministicRng(0x3001),
      clock,
    });
    const adminB = new IdentityService({
      store: new InMemorySecretStore(),
      rng: createDeterministicRng(0x3002),
      clock,
    });
    const memberStore = new InMemorySecretStore();
    const member = new IdentityService({
      store: memberStore,
      rng: createDeterministicRng(0x3003),
      clock,
    });
    const otherDevice = new IdentityService({
      store: new InMemorySecretStore(),
      rng: createDeterministicRng(0x3004),
      clock,
    });

    const teamA = await adminA.createTeam('Team-A', 'Admin-A');
    const teamB = await adminB.createTeam('Team-B', 'Admin-B');
    expect(teamA.ok && teamB.ok).toBe(true);
    if (!teamA.ok || !teamB.ok) {
      throw new Error('Failed to create test teams');
    }

    // Member pins Team-B, but gets welcome from Team-A
    expect(member.parseInvite(teamB.value.inviteText).ok).toBe(true);
    expect((await member.confirmInvite()).ok).toBe(true);
    const memberReq = await member.createJoinRequest('Scout-1');
    expect(memberReq.ok).toBe(true);
    if (!memberReq.ok) {
      throw new Error('Failed join request');
    }

    const welcomeFromA = await adminA.issueWelcome(memberReq.value.requestText, MemberRole.MEMBER);
    expect(welcomeFromA.ok).toBe(true);
    if (!welcomeFromA.ok) {
      throw new Error('Failed welcome');
    }

    const wrongRootRes = await member.acceptWelcome(welcomeFromA.value.welcomeText);
    expect(wrongRootRes.ok).toBe(false);
    if (!wrongRootRes.ok) {
      expect(wrongRootRes.error.code).toBe('CERT_VERIFICATION_FAILED');
    }
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_CERT)).toBe(false);
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_KEYRING)).toBe(false);

    // Tampered join request (flip a byte in payload)
    const tamperedBytes = memberReq.value.requestBytes.slice();
    tamperedBytes[66] ^= 0x01;
    const tamperedReqRes = await adminA.issueWelcome(
      encodeJoinRequestText(tamperedBytes),
      MemberRole.MEMBER
    );
    expect(tamperedReqRes.ok).toBe(false);
    if (!tamperedReqRes.ok) {
      expect(tamperedReqRes.error.code).toBe('INVALID_JOIN_REQUEST');
      expect(tamperedReqRes.error.detail).toBe('BAD_SIGNATURE');
    }

    // Victim's signingPub signed with attacker's signingPrivateKey
    const victim = generateDeviceIdentity(createDeterministicRng(0x3098));
    const attacker = generateDeviceIdentity(createDeterministicRng(0x3099));
    const forgedPrefix = new Uint8Array(66 + 6);
    forgedPrefix[0] = 1;
    forgedPrefix.set(victim.signingPublicKey, 1);
    forgedPrefix.set(attacker.agreementPublicKey, 33);
    forgedPrefix[65] = 6;
    forgedPrefix.set([0x56, 0x69, 0x63, 0x74, 0x69, 0x6d], 66); // "Victim"
    const forgedSig = ed25519SignWithDomain(
      attacker.signingPrivateKey,
      DOMAIN_LABELS.JOINREQ,
      forgedPrefix
    );
    const forgedBytes = new Uint8Array(forgedPrefix.byteLength + forgedSig.byteLength);
    forgedBytes.set(forgedPrefix, 0);
    forgedBytes.set(forgedSig, forgedPrefix.byteLength);

    expect(decodeJoinRequest(forgedBytes)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    const forgedIssueRes = await adminA.issueWelcome(
      encodeJoinRequestText(forgedBytes),
      MemberRole.MEMBER
    );
    expect(forgedIssueRes.ok).toBe(false);
    if (!forgedIssueRes.ok) {
      expect(forgedIssueRes.error.code).toBe('INVALID_JOIN_REQUEST');
    }

    // Welcome meant for member rejected by otherDevice (even with Team-A pinned)
    expect(otherDevice.parseInvite(teamA.value.inviteText).ok).toBe(true);
    expect((await otherDevice.confirmInvite()).ok).toBe(true);
    const wrongDeviceRes = await otherDevice.acceptWelcome(welcomeFromA.value.welcomeText);
    expect(wrongDeviceRes.ok).toBe(false);
    if (!wrongDeviceRes.ok) {
      expect(wrongDeviceRes.error.code).toBe('KEY_MISMATCH');
    }

    // Non-admin calling issueWelcome / rotateRoomKey / exportRootBackup fails with NOT_ADMIN
    expect(member.parseInvite(teamA.value.inviteText).ok).toBe(true);
    expect((await member.confirmInvite()).ok).toBe(true);
    expect((await member.acceptWelcome(welcomeFromA.value.welcomeText)).ok).toBe(true);

    const nonAdminIssue = await member.issueWelcome(memberReq.value.requestText, MemberRole.MEMBER);
    expect(nonAdminIssue.ok).toBe(false);
    if (!nonAdminIssue.ok) {
      expect(nonAdminIssue.error.code).toBe('NOT_ADMIN');
    }
    const nonAdminRotate = await member.rotateRoomKey(DEFAULT_ROOM_ID, []);
    expect(nonAdminRotate.ok).toBe(false);
    if (!nonAdminRotate.ok) {
      expect(nonAdminRotate.error.code).toBe('NOT_ADMIN');
    }
    const nonAdminExport = await member.exportRootBackup({
      kind: 'passphrase',
      passphrase: 'some-long-passphrase-123',
    });
    expect(nonAdminExport.ok).toBe(false);
    if (!nonAdminExport.ok) {
      expect(nonAdminExport.error.code).toBe('NOT_ADMIN');
    }
  });

  it('acceptWelcome is atomic: one tampered grant stores NOTHING', async () => {
    const clock = createClock();
    const admin = new IdentityService({
      store: new InMemorySecretStore(),
      rng: createDeterministicRng(0x4001),
      clock,
    });
    const memberStore = new InMemorySecretStore();
    const member = new IdentityService({
      store: memberStore,
      rng: createDeterministicRng(0x4002),
      clock,
    });

    const team = await admin.createTeam('Atomic Team', 'Admin-A');
    expect(team.ok).toBe(true);
    if (!team.ok) {
      throw new Error('createTeam failed');
    }

    expect(member.parseInvite(team.value.inviteText).ok).toBe(true);
    expect((await member.confirmInvite()).ok).toBe(true);
    const req = await member.createJoinRequest('Unit-7');
    expect(req.ok).toBe(true);
    if (!req.ok) {
      throw new Error('createJoinRequest failed');
    }

    const welcome = await admin.issueWelcome(req.value.requestText, MemberRole.MEMBER);
    expect(welcome.ok).toBe(true);
    if (!welcome.ok) {
      throw new Error('issueWelcome failed');
    }

    // Build a WelcomeBundle containing [validGrant, tamperedGrant]
    const decoded = decodeWelcomeText(welcome.value.welcomeText);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) {
      throw new Error('decodeWelcomeText failed');
    }
    const validGrant = decoded.bundle.grants[0];
    const tamperedGrant = validGrant.slice();
    tamperedGrant[110] ^= 0x80; // flip ciphertext byte inside second grant

    const badBundle = encodeWelcome(decoded.bundle.certBytes, [validGrant, tamperedGrant]);
    const acceptRes = await member.acceptWelcome(encodeWelcomeText(badBundle));
    expect(acceptRes.ok).toBe(false);
    if (!acceptRes.ok) {
      expect(acceptRes.error.code).toBe('KEYGRANT_FAILED');
    }

    // Verify ZERO cert and ZERO keyring written!
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_CERT)).toBe(false);
    expect(memberStore.map.has(IDENTITY_STORAGE_KEYS.TEAM_KEYRING)).toBe(false);
  });

  it('treats corrupted or undecryptable storage entries as typed STORAGE_CORRUPTED without crashing or partially loading', async () => {
    const clock = createClock();
    const store = new InMemorySecretStore();
    const svc = new IdentityService({
      store,
      rng: createDeterministicRng(0x5001),
      clock,
    });

    const created = await svc.createTeam('CorruptTest', 'Lead');
    expect(created.ok).toBe(true);

    // 1. Undecryptable (throwing) Keystore entry on keyring
    store.throwingKeys.add(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);
    const stateThrown = await svc.getPublicState();
    expect(stateThrown.ok).toBe(false);
    if (!stateThrown.ok) {
      expect(stateThrown.error.code).toBe('STORAGE_CORRUPTED');
    }
    store.throwingKeys.delete(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);

    // 2. Truncated / bad-version keyring blob
    const origKeyring = store.map.get(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);
    store.map.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, new Uint8Array([99, 0, 1]));
    const stateBadKeyring = await svc.getPublicState();
    expect(stateBadKeyring.ok).toBe(false);
    if (!stateBadKeyring.ok) {
      expect(stateBadKeyring.error.code).toBe('STORAGE_CORRUPTED');
    }
    if (origKeyring) {
      store.map.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, origKeyring);
    }

    // 3. Corrupted device signing seed (wrong length)
    const origSign = store.map.get(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED);
    store.map.set(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED, new Uint8Array([1, 2, 3]));
    const ensureRes = await svc.ensureDeviceIdentity();
    expect(ensureRes.ok).toBe(false);
    if (!ensureRes.ok) {
      expect(ensureRes.error.code).toBe('STORAGE_CORRUPTED');
    }
    if (origSign) {
      store.map.set(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED, origSign);
    }

    // 4. Half-missing device seeds (partial state)
    await store.delete(IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED);
    const partialRes = await svc.ensureDeviceIdentity();
    expect(partialRes.ok).toBe(false);
    if (!partialRes.ok) {
      expect(partialRes.error.code).toBe('STORAGE_CORRUPTED');
    }
  });

  it('rotateRoomKey advances epoch, preserves previous epoch across reloads, and yields openable KeyGrants', async () => {
    const clock = createClock();
    const adminStore = new InMemorySecretStore();
    const memberStore = new InMemorySecretStore();
    const admin = new IdentityService({
      store: adminStore,
      rng: createDeterministicRng(0x6001),
      clock,
    });
    const member = new IdentityService({
      store: memberStore,
      rng: createDeterministicRng(0x6002),
      clock,
    });

    const team = await admin.createTeam('RotateTeam', 'Admin-R');
    expect(team.ok).toBe(true);
    if (!team.ok) {
      throw new Error('createTeam failed');
    }

    const oldKeyRes = await admin.getRoomKey(DEFAULT_ROOM_ID, 1);
    expect(oldKeyRes.ok && oldKeyRes.value !== null).toBe(true);
    const oldKeyHex = oldKeyRes.ok && oldKeyRes.value ? bytesToHex(oldKeyRes.value.key) : '';

    expect(member.parseInvite(team.value.inviteText).ok).toBe(true);
    expect((await member.confirmInvite()).ok).toBe(true);
    const req = await member.createJoinRequest('Member-R');
    expect(req.ok).toBe(true);
    if (!req.ok) {
      throw new Error('createJoinRequest failed');
    }

    const welcome = await admin.issueWelcome(req.value.requestText, MemberRole.MEMBER);
    expect(welcome.ok).toBe(true);
    if (!welcome.ok) {
      throw new Error('issueWelcome failed');
    }
    expect((await member.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

    const memberCertRes = await member.getOwnCertBytes();
    expect(memberCertRes.ok && memberCertRes.value !== null).toBe(true);
    if (!memberCertRes.ok || !memberCertRes.value) {
      throw new Error('Missing member cert');
    }

    // Rotate room 1 -> epoch 2
    const rotated = await admin.rotateRoomKey(DEFAULT_ROOM_ID, [memberCertRes.value]);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) {
      throw new Error(rotated.error.message);
    }
    expect(rotated.value.keyEpoch).toBe(2);
    expect(rotated.value.grants.length).toBe(1);

    // Reload from a brand new IdentityService instance backed by adminStore
    const adminReloaded = new IdentityService({
      store: adminStore,
      rng: createDeterministicRng(0x6099),
      clock,
    });
    const epochsRes = await adminReloaded.listRoomEpochs(DEFAULT_ROOM_ID);
    expect(epochsRes.ok).toBe(true);
    if (epochsRes.ok) {
      expect(epochsRes.value).toEqual([2, 1]);
    }

    const prevKeyAfterReload = await adminReloaded.getRoomKey(DEFAULT_ROOM_ID, 1);
    const currKeyAfterReload = await adminReloaded.getRoomKey(DEFAULT_ROOM_ID, 2);
    expect(prevKeyAfterReload.ok && prevKeyAfterReload.value !== null).toBe(true);
    expect(currKeyAfterReload.ok && currKeyAfterReload.value !== null).toBe(true);
    if (
      prevKeyAfterReload.ok &&
      prevKeyAfterReload.value &&
      currKeyAfterReload.ok &&
      currKeyAfterReload.value
    ) {
      expect(bytesToHex(prevKeyAfterReload.value.key)).toBe(oldKeyHex);
      expect(bytesToHex(currKeyAfterReload.value.key)).not.toBe(oldKeyHex);

      // Member opens rotated KeyGrant and gets exact epoch 2 key
      const memberIdentity = await member.ensureDeviceIdentity();
      expect(memberIdentity.ok).toBe(true);
      if (memberIdentity.ok) {
        const opened = openKeyGrant(
          rotated.value.grants[0],
          memberIdentity.value,
          team.value.invite.rootPub
        );
        expect(opened.ok).toBe(true);
        if (opened.ok) {
          expect(opened.grant.keyEpoch).toBe(2);
          expect(bytesToHex(opened.grant.roomKey)).toBe(bytesToHex(currKeyAfterReload.value.key));
        }
      }
    }
  });

  it('secret hygiene: never logs any seed, root key, room key, or passphrase during full lifecycle', async () => {
    const loggedStrings: string[] = [];
    const unsubscribe = addLogSink((entry: LogEntry) => {
      loggedStrings.push(entry.message);
      if (entry.meta !== undefined) {
        loggedStrings.push(JSON.stringify(entry.meta));
      }
    });

    try {
      const clock = createClock();
      const adminStore = new InMemorySecretStore();
      const memberStore = new InMemorySecretStore();
      const admin = new IdentityService({
        store: adminStore,
        rng: createDeterministicRng(0x7001),
        clock,
      });
      const member = new IdentityService({
        store: memberStore,
        rng: createDeterministicRng(0x7002),
        clock,
      });

      const passphrase = 'super-secret-backup-passphrase-42';
      const team = await admin.createTeam('Hygiene Squad', 'Cmdr-H');
      expect(team.ok).toBe(true);
      if (!team.ok) {
        throw new Error('createTeam failed');
      }

      expect(member.parseInvite(team.value.inviteText).ok).toBe(true);
      expect((await member.confirmInvite()).ok).toBe(true);
      const req = await member.createJoinRequest('Radio-H');
      expect(req.ok).toBe(true);
      if (!req.ok) {
        throw new Error('createJoinRequest failed');
      }

      const welcome = await admin.issueWelcome(req.value.requestText, MemberRole.MEMBER);
      expect(welcome.ok).toBe(true);
      if (!welcome.ok) {
        throw new Error('issueWelcome failed');
      }
      expect((await member.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

      const memberCert = await member.getOwnCertBytes();
      expect(memberCert.ok && memberCert.value !== null).toBe(true);

      const roomKeyEp1 = await admin.getRoomKey(DEFAULT_ROOM_ID, 1);
      if (memberCert.ok && memberCert.value) {
        expect((await admin.rotateRoomKey(DEFAULT_ROOM_ID, [memberCert.value])).ok).toBe(true);
      }
      const roomKeyEp2 = await admin.getRoomKey(DEFAULT_ROOM_ID, 2);

      const backup = await admin.exportRootBackup({
        kind: 'passphrase',
        passphrase,
        params: { log2N: 10, r: 8, p: 1 },
      });
      expect(backup.ok).toBe(true);
      if (backup.ok) {
        expect((await admin.importRootBackup(backup.value.file, passphrase)).ok).toBe(true);
      }
      const rcBackup = await admin.exportRootBackup({ kind: 'recoveryCode' });
      expect(rcBackup.ok && rcBackup.value.recoveryCode !== undefined).toBe(true);
      const recoveryCodeText = rcBackup.ok ? (rcBackup.value.recoveryCode ?? '') : '';
      if (rcBackup.ok) {
        expect(
          (
            await admin.importRootBackup(rcBackup.value.file, {
              kind: 'recoveryCode',
              code: recoveryCodeText,
            })
          ).ok
        ).toBe(true);
      }

      // Collect all secret byte blobs BEFORE wiping
      const secrets: Uint8Array[] = [];
      const secretKeys = [
        IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED,
        IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED,
        IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED,
      ];
      for (const s of [adminStore, memberStore]) {
        for (const k of secretKeys) {
          const v = s.map.get(k);
          if (v && v.byteLength > 1) {
            secrets.push(v.slice(1)); // raw 32-byte seed
          }
        }
      }
      if (roomKeyEp1.ok && roomKeyEp1.value) {
        secrets.push(roomKeyEp1.value.key);
      }
      if (roomKeyEp2.ok && roomKeyEp2.value) {
        secrets.push(roomKeyEp2.value.key);
      }

      await admin.wipe();
      await member.wipe();

      expect(loggedStrings.length).toBeGreaterThan(0);
      expect(secrets.length).toBeGreaterThanOrEqual(7);

      const allLogsLower = loggedStrings.join('\n').toLowerCase();
      const allLogsRaw = loggedStrings.join('\n');
      expect(allLogsRaw).not.toContain(passphrase);
      expect(recoveryCodeText.length).toBe(34);
      expect(allLogsRaw.toUpperCase()).not.toContain(recoveryCodeText);
      expect(allLogsRaw.toUpperCase()).not.toContain(recoveryCodeText.replace(/-/g, ''));

      for (const secret of secrets) {
        expect(allLogsLower).not.toContain(bytesToHex(secret).toLowerCase());
        expect(allLogsRaw).not.toContain(base64UrlEncode(secret));
      }
    } finally {
      unsubscribe();
    }
  });

  it('getHandshakeCredentials returns null before team membership and verified copies after onboarding without leaking signing key', async () => {
    const loggedStrings: string[] = [];
    const unsubscribe = addLogSink((entry) => {
      loggedStrings.push(JSON.stringify(entry));
    });
    try {
      const clock = createClock();
      const admin = new IdentityService({
        store: new InMemorySecretStore(),
        rng: createDeterministicRng(0x6101),
        clock,
      });
      const member = new IdentityService({
        store: new InMemorySecretStore(),
        rng: createDeterministicRng(0x6102),
        clock,
      });

      const emptyCreds = await admin.getHandshakeCredentials();
      expect(emptyCreds).toEqual({ ok: true, value: null });

      const team = await admin.createTeam('Squad', 'Lead');
      expect(team.ok).toBe(true);
      if (!team.ok) {
        throw new Error('createTeam failed');
      }

      const adminCreds = await admin.getHandshakeCredentials();
      expect(adminCreds.ok).toBe(true);
      if (!adminCreds.ok || !adminCreds.value) {
        throw new Error('admin getHandshakeCredentials failed');
      }
      expect(adminCreds.value.signingPrivateKey.byteLength).toBe(32);
      expect(adminCreds.value.role).toBe(MemberRole.ADMIN);
      expect(adminCreds.value.teamId).toEqual(team.value.invite.teamId);

      // Member onboarding
      expect(member.parseInvite(team.value.inviteText).ok).toBe(true);
      expect((await member.confirmInvite()).ok).toBe(true);
      const req = await member.createJoinRequest('Scout');
      expect(req.ok).toBe(true);
      if (!req.ok) {
        throw new Error('createJoinRequest failed');
      }
      const welcome = await admin.issueWelcome(req.value.requestText, MemberRole.MEMBER);
      expect(welcome.ok).toBe(true);
      if (!welcome.ok) {
        throw new Error('issueWelcome failed');
      }
      expect((await member.acceptWelcome(welcome.value.welcomeText)).ok).toBe(true);

      const memberCreds = await member.getHandshakeCredentials();
      expect(memberCreds.ok).toBe(true);
      if (!memberCreds.ok || !memberCreds.value) {
        throw new Error('member getHandshakeCredentials failed');
      }
      expect(memberCreds.value.role).toBe(MemberRole.MEMBER);
      expect(memberCreds.value.teamId).toEqual(team.value.invite.teamId);

      const combinedLogs = loggedStrings.join('\n').toLowerCase();
      expect(combinedLogs).not.toContain(bytesToHex(adminCreds.value.signingPrivateKey));
      expect(combinedLogs).not.toContain(bytesToHex(memberCreds.value.signingPrivateKey));
    } finally {
      unsubscribe();
    }
  });
});
