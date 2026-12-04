import { ed25519Verify, hashSha256, type RandomSource } from '../../crypto';
import {
  MemberRole,
  generateDeviceIdentity,
  generateTeamRoot,
  issueCert,
  issueRevocation,
} from '../../identity';
import { bytesToHex, compareBytes } from '../../protocol';
import { MemberDirectory, type SignatureVerifier } from '../index';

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

function makeCountingVerifier(): {
  verifier: SignatureVerifier;
  calls: () => number;
  reset: () => void;
} {
  let count = 0;
  return {
    verifier: {
      verify(sig, msg, pub) {
        count += 1;
        return ed25519Verify(sig, msg, pub);
      },
    },
    calls: () => count,
    reset: () => {
      count = 0;
    },
  };
}

describe('core/directory MemberDirectory', () => {
  it('verifies certs once at ingestion, caches result, and trusts loadTrusted without re-verifying', () => {
    const rng = makeRng(0x1001);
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

    const counter = makeCountingVerifier();
    const dir = new MemberDirectory(root.publicKey, { verifier: counter.verifier });

    // First ingestion verifies once.
    const r1 = dir.addCert(aliceCert, 2000);
    expect(r1.ok && r1.status === 'ADDED').toBe(true);
    expect(counter.calls()).toBe(1);

    // Duplicate ingestion hits cache / existing without re-verifying.
    const r2 = dir.addCert(aliceCert, 2000);
    expect(r2.ok && r2.status === 'DUPLICATE').toBe(true);
    expect(counter.calls()).toBe(1);

    // Second peer adds 1 verification.
    const r3 = dir.addCert(bobCert, 2000);
    expect(r3.ok && r3.status === 'ADDED').toBe(true);
    expect(counter.calls()).toBe(2);

    // listMembers and summary are deterministically sorted bytewise by peerId.
    const members = dir.listMembers();
    expect(members.length).toBe(2);
    expect(compareBytes(members[0].peerId, members[1].peerId)).toBeLessThan(0);

    const summary = dir.summary();
    expect(summary.certs.length).toBe(2);
    expect(summary.revocations.length).toBe(0);
    expect(compareBytes(summary.certs[0].peerId, summary.certs[1].peerId)).toBeLessThan(0);
    const expectedAliceHash = hashSha256(aliceCert);
    const aliceItem = summary.certs.find((c) => bytesToHex(c.peerId) === bytesToHex(alice.peerId));
    expect(aliceItem && bytesToHex(aliceItem.certHash)).toBe(bytesToHex(expectedAliceHash));

    // loadTrusted loads without calling verifier at all.
    const counter2 = makeCountingVerifier();
    const dir2 = new MemberDirectory(root.publicKey, { verifier: counter2.verifier });
    const loaded = dir2.loadTrusted([aliceCert, bobCert], []);
    expect(loaded).toEqual({ certsLoaded: 2, revocationsLoaded: 0, skipped: 0 });
    expect(counter2.calls()).toBe(0);
    expect(dir2.getCert(alice.peerId)?.name).toBe('Alice');
    // Re-adding already-trusted cert stays 0 verifications.
    expect(dir2.addCert(aliceCert, 2000).ok).toBe(true);
    expect(counter2.calls()).toBe(0);
  });

  it('replaces a cert ONLY if issuedAt is strictly greater', () => {
    const rng = makeRng(0x1002);
    const root = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);

    const makeCert = (issuedAt: number, name: string) =>
      issueCert(
        {
          teamId: root.teamId,
          signingPub: alice.signingPublicKey,
          agreementPub: alice.agreementPublicKey,
          role: MemberRole.MEMBER,
          issuedAt,
          notAfter: 0,
          name,
        },
        root.privateKey
      );

    const certT100 = makeCert(100, 'Alice-v1');
    const certT100Alt = makeCert(100, 'Alice-same-t');
    const certT90 = makeCert(90, 'Alice-older');
    const certT101 = makeCert(101, 'Alice-v2');

    const dir = new MemberDirectory(root.publicKey);
    expect(dir.addCert(certT100, 200)).toMatchObject({ ok: true, status: 'ADDED' });
    expect(dir.getCert(alice.peerId)?.name).toBe('Alice-v1');

    // Equal issuedAt (different bytes) -> STALE, keep first.
    expect(dir.addCert(certT100Alt, 200)).toEqual({ ok: false, reason: 'STALE' });
    expect(dir.getCert(alice.peerId)?.name).toBe('Alice-v1');

    // Lower issuedAt -> STALE, keep first.
    expect(dir.addCert(certT90, 200)).toEqual({ ok: false, reason: 'STALE' });
    expect(dir.getCert(alice.peerId)?.name).toBe('Alice-v1');

    // Strictly greater issuedAt -> REPLACED.
    expect(dir.addCert(certT101, 200)).toMatchObject({ ok: true, status: 'REPLACED' });
    expect(dir.getCert(alice.peerId)?.name).toBe('Alice-v2');
  });

  it('revocation always wins over a cert regardless of arrival order', () => {
    const rng = makeRng(0x1003);
    const root = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);

    const cert = issueCert(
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
    const newerCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.ADMIN,
        issuedAt: 5000,
        notAfter: 0,
        name: 'Alice-reissued',
      },
      root.privateKey
    );
    const rev = issueRevocation(
      { teamId: root.teamId, revokedPeerId: alice.peerId, revSeq: 1, issuedAt: 1500 },
      root.privateKey
    );

    // Order 1: cert first, then revocation.
    const dirA = new MemberDirectory(root.publicKey);
    expect(dirA.addCert(cert, 2000).ok).toBe(true);
    expect(dirA.isRevoked(alice.peerId)).toBe(false);
    expect(dirA.addRevocation(rev)).toMatchObject({ ok: true, status: 'ADDED' });
    expect(dirA.isRevoked(alice.peerId)).toBe(true);
    expect(dirA.getCert(alice.peerId)).toBeNull();
    expect(dirA.listMembers()).toEqual([]);
    expect(dirA.addCert(newerCert, 6000)).toEqual({ ok: false, reason: 'REVOKED' });

    // Order 2: revocation first, then cert.
    const dirB = new MemberDirectory(root.publicKey);
    expect(dirB.addRevocation(rev)).toMatchObject({ ok: true, status: 'ADDED' });
    expect(dirB.addCert(cert, 2000)).toEqual({ ok: false, reason: 'REVOKED' });
    expect(dirB.addCert(newerCert, 6000)).toEqual({ ok: false, reason: 'REVOKED' });
    expect(dirB.isRevoked(alice.peerId)).toBe(true);
    expect(dirB.getCert(alice.peerId)).toBeNull();

    // Both end with identical summaries.
    expect(dirA.summary()).toEqual(dirB.summary());
    expect(dirA.summary().revocations.length).toBe(1);
    expect(dirA.summary().revocations[0].revSeq).toBe(1);
  });

  it('rejects forged certs, forged revocations, wrong team, and expired certs', () => {
    const rng = makeRng(0x1004);
    const root = generateTeamRoot(rng);
    const rogueRoot = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);

    const validCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 2000,
        name: 'Alice',
      },
      root.privateKey
    );
    const forgedCert = validCert.slice();
    forgedCert[forgedCert.length - 1] ^= 0x01;

    const rogueTeamCert = issueCert(
      {
        teamId: rogueRoot.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 0,
        name: 'Alice',
      },
      rogueRoot.privateKey
    );

    const validRev = issueRevocation(
      { teamId: root.teamId, revokedPeerId: alice.peerId, revSeq: 1, issuedAt: 1500 },
      root.privateKey
    );
    const forgedRev = validRev.slice();
    forgedRev[forgedRev.length - 1] ^= 0x01;

    const rogueTeamRev = issueRevocation(
      { teamId: rogueRoot.teamId, revokedPeerId: alice.peerId, revSeq: 1, issuedAt: 1500 },
      rogueRoot.privateKey
    );

    const counter = makeCountingVerifier();
    const dir = new MemberDirectory(root.publicKey, { verifier: counter.verifier });

    // Forged cert rejected and cached as failed (2nd attempt uses 0 verifications).
    expect(dir.addCert(forgedCert, 1500)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(counter.calls()).toBe(1);
    expect(dir.addCert(forgedCert, 1500)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(counter.calls()).toBe(1);

    // Wrong team cert rejected before signature check.
    expect(dir.addCert(rogueTeamCert, 1500)).toEqual({ ok: false, reason: 'TEAM_ID_MISMATCH' });
    expect(counter.calls()).toBe(1);

    // Expired cert rejected.
    expect(dir.addCert(validCert, 2000)).toEqual({ ok: false, reason: 'EXPIRED' });
    expect(dir.getCert(alice.peerId)).toBeNull();

    // Forged revocation rejected.
    expect(dir.addRevocation(forgedRev)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(dir.isRevoked(alice.peerId)).toBe(false);

    // Wrong team revocation rejected.
    expect(dir.addRevocation(rogueTeamRev)).toEqual({ ok: false, reason: 'TEAM_ID_MISMATCH' });
    expect(dir.isRevoked(alice.peerId)).toBe(false);
  });
});
