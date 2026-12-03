import { DOMAIN_LABELS, ed25519SignWithDomain, hashSha256, type RandomSource } from '../../crypto';
import { bytesEqual } from '../../protocol';
import {
  CERT_FIXED_HEADER_SIZE,
  KEYGRANT_SIZE,
  MemberRole,
  PeerTable,
  REVOCATION_SIZE,
  createKeyGrant,
  decodeCert,
  decodeRevocation,
  generateDeviceIdentity,
  generateTeamRoot,
  isRevoked,
  issueCert,
  issueRevocation,
  openKeyGrant,
  verifyCert,
  verifyRevocation,
} from '../index';

function makeDeterministicRng(initialSeed: number): RandomSource {
  let state = initialSeed >>> 0;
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

describe('core/identity (keys, certs, revocations, peer table, KeyGrant)', () => {
  it('generates DeviceIdentity and TeamRootIdentity matching PROTOCOL.md peerId/shortId derivation', () => {
    const rng = makeDeterministicRng(101);
    const root = generateTeamRoot(rng);
    const device = generateDeviceIdentity(rng);

    expect(bytesEqual(root.teamId, hashSha256(root.publicKey))).toBe(true);
    expect(bytesEqual(device.peerId, hashSha256(device.signingPublicKey))).toBe(true);
    expect(bytesEqual(device.senderShortId, device.peerId.subarray(0, 8))).toBe(true);
  });

  it('certificates: valid, tamper each field, wrong root, expired, bad name length, invalid UTF-8, unknown role', () => {
    const rng = makeDeterministicRng(202);
    const root = generateTeamRoot(rng);
    const otherRoot = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);

    const certBytes = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.SUPERVISOR,
        issuedAt: 1000,
        notAfter: 2000,
        name: 'Alice',
      },
      root.privateKey
    );

    const decoded = decodeCert(certBytes);
    expect(decoded.ok).toBe(true);

    const valid = verifyCert(certBytes, root.publicKey, 1500);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.cert.name).toBe('Alice');
      expect(valid.cert.role).toBe(MemberRole.SUPERVISOR);
      expect(bytesEqual(valid.cert.peerId, alice.peerId)).toBe(true);
    }

    // Expired at nowSec === notAfter and nowSec > notAfter
    expect(verifyCert(certBytes, root.publicKey, 2000)).toEqual({ ok: false, reason: 'EXPIRED' });
    expect(verifyCert(certBytes, root.publicKey, 2500)).toEqual({ ok: false, reason: 'EXPIRED' });

    // Never-expiring certificate (notAfter === 0)
    const neverExpires = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.ADMIN,
        issuedAt: 1000,
        notAfter: 0,
        name: 'Lead',
      },
      root.privateKey
    );
    expect(verifyCert(neverExpires, root.publicKey, 0xffffffff).ok).toBe(true);

    // Wrong root key -> TEAM_ID_MISMATCH
    expect(verifyCert(certBytes, otherRoot.publicKey, 1500)).toEqual({
      ok: false,
      reason: 'TEAM_ID_MISMATCH',
    });

    // Tamper each field one at a time -> must be rejected
    const tamperOffsets = [
      { label: 'version', offset: 0, expectReason: 'BAD_VERSION' },
      { label: 'teamId', offset: 5, expectReason: 'TEAM_ID_MISMATCH' },
      { label: 'signingPub', offset: 33, expectReason: 'BAD_SIGNATURE' },
      { label: 'agreementPub', offset: 65, expectReason: 'BAD_SIGNATURE' },
      {
        label: 'role_valid_value_but_tampered',
        offset: 97,
        newVal: 2,
        expectReason: 'BAD_SIGNATURE',
      },
      { label: 'role_unknown_value', offset: 97, newVal: 9, expectReason: 'BAD_ROLE' },
      { label: 'issuedAt', offset: 101, expectReason: 'BAD_SIGNATURE' },
      { label: 'notAfter', offset: 105, expectReason: 'BAD_SIGNATURE' },
      { label: 'nameLen', offset: 106, expectReason: 'BAD_LENGTH' },
      { label: 'name', offset: 107, expectReason: 'BAD_SIGNATURE' },
      { label: 'signature', offset: certBytes.byteLength - 1, expectReason: 'BAD_SIGNATURE' },
    ];

    for (const tc of tamperOffsets) {
      const copy = certBytes.slice();
      copy[tc.offset] = tc.newVal !== undefined ? tc.newVal : copy[tc.offset] ^ 0x01;
      expect(verifyCert(copy, root.publicKey, 1500)).toEqual({
        ok: false,
        reason: tc.expectReason,
      });
    }

    // Bad name length (0 bytes and 33 bytes) properly signed to prove structural BAD_NAME check
    for (const badLen of [0, 33]) {
      const prefix = new Uint8Array(CERT_FIXED_HEADER_SIZE + badLen);
      prefix[0] = 1;
      prefix.set(root.teamId, 1);
      prefix.set(alice.signingPublicKey, 33);
      prefix.set(alice.agreementPublicKey, 65);
      prefix[97] = MemberRole.MEMBER;
      prefix[106] = badLen;
      prefix.fill(0x41, 107);
      const sig = ed25519SignWithDomain(root.privateKey, DOMAIN_LABELS.CERT, prefix);
      const badCert = new Uint8Array(prefix.byteLength + sig.byteLength);
      badCert.set(prefix, 0);
      badCert.set(sig, prefix.byteLength);
      expect(verifyCert(badCert, root.publicKey, 1500)).toEqual({ ok: false, reason: 'BAD_NAME' });
    }

    // Invalid UTF-8 bytes in name
    const badUtf8Prefix = new Uint8Array(CERT_FIXED_HEADER_SIZE + 2);
    badUtf8Prefix[0] = 1;
    badUtf8Prefix.set(root.teamId, 1);
    badUtf8Prefix.set(alice.signingPublicKey, 33);
    badUtf8Prefix.set(alice.agreementPublicKey, 65);
    badUtf8Prefix[97] = MemberRole.MEMBER;
    badUtf8Prefix[106] = 2;
    badUtf8Prefix[107] = 0xff;
    badUtf8Prefix[108] = 0xfe;
    const badUtf8Sig = ed25519SignWithDomain(root.privateKey, DOMAIN_LABELS.CERT, badUtf8Prefix);
    const badUtf8Cert = new Uint8Array(badUtf8Prefix.byteLength + 64);
    badUtf8Cert.set(badUtf8Prefix, 0);
    badUtf8Cert.set(badUtf8Sig, badUtf8Prefix.byteLength);
    expect(verifyCert(badUtf8Cert, root.publicKey, 1500)).toEqual({
      ok: false,
      reason: 'BAD_NAME',
    });
  });

  it('revocations: valid & forged records, isRevoked, and PeerTable rejects revoked member certs', () => {
    const rng = makeDeterministicRng(303);
    const root = generateTeamRoot(rng);
    const attacker = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);
    const bob = generateDeviceIdentity(rng);

    const aliceCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 100,
        notAfter: 0,
        name: 'Alice',
      },
      root.privateKey
    );

    const revBytes = issueRevocation(
      {
        teamId: root.teamId,
        revokedPeerId: alice.peerId,
        revSeq: 1,
        issuedAt: 200,
      },
      root.privateKey
    );
    expect(revBytes.byteLength).toBe(REVOCATION_SIZE);
    expect(decodeRevocation(revBytes).ok).toBe(true);

    const verifiedRev = verifyRevocation(revBytes, root.publicKey);
    expect(verifiedRev.ok).toBe(true);
    if (!verifiedRev.ok) {
      throw new Error('Expected valid revocation');
    }

    expect(isRevoked(alice.peerId, [verifiedRev.record])).toBe(true);
    expect(isRevoked(bob.peerId, [verifiedRev.record])).toBe(false);

    // Forged revocation signed by attacker with victim teamId -> BAD_SIGNATURE
    const forgedRev = issueRevocation(
      {
        teamId: root.teamId,
        revokedPeerId: bob.peerId,
        revSeq: 2,
        issuedAt: 201,
      },
      attacker.privateKey
    );
    expect(verifyRevocation(forgedRev, root.publicKey)).toEqual({
      ok: false,
      reason: 'BAD_SIGNATURE',
    });

    // PeerTable admits Alice, then revoking Alice evicts her and rejects re-admission
    const table = new PeerTable(root.publicKey);
    expect(table.admitPeer(aliceCert, 150).ok).toBe(true);
    expect(table.getByPeerId(alice.peerId)?.name).toBe('Alice');
    expect(table.findByShortId(alice.senderShortId)).toHaveLength(1);

    expect(table.addRevocation(forgedRev).ok).toBe(false);
    expect(table.addRevocation(revBytes).ok).toBe(true);
    expect(table.getByPeerId(alice.peerId)).toBeNull();
    expect(table.admitPeer(aliceCert, 250)).toEqual({ ok: false, reason: 'REVOKED' });
  });

  it('KeyGrant: opens for intended recipient, rejects wrong recipient, tampered bytes, and wrong issuer', () => {
    const rng = makeDeterministicRng(404);
    const root = generateTeamRoot(rng);
    const otherRoot = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);
    const bob = generateDeviceIdentity(rng);
    const roomKey = rng.bytes(32);

    const grantBytes = createKeyGrant(
      {
        teamId: root.teamId,
        roomId: 9,
        keyEpoch: 2,
        recipientPeerId: alice.peerId,
        recipientAgreementPub: alice.agreementPublicKey,
        roomKey,
      },
      root.privateKey,
      rng
    );
    expect(grantBytes.byteLength).toBe(KEYGRANT_SIZE);

    // Valid open by Alice
    const opened = openKeyGrant(grantBytes, alice, root.publicKey);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(bytesEqual(opened.grant.roomKey, roomKey)).toBe(true);
      expect(opened.grant.roomId).toBe(9);
      expect(opened.grant.keyEpoch).toBe(2);
    }

    // Wrong recipient (Bob cannot open Alice's grant)
    expect(openKeyGrant(grantBytes, bob, root.publicKey)).toEqual({
      ok: false,
      reason: 'WRONG_RECIPIENT',
    });

    // Wrong issuer root
    expect(openKeyGrant(grantBytes, alice, otherRoot.publicKey)).toEqual({
      ok: false,
      reason: 'TEAM_ID_MISMATCH',
    });

    // Forged signature with matching teamId
    const forgedGrant = createKeyGrant(
      {
        teamId: root.teamId,
        roomId: 9,
        keyEpoch: 2,
        recipientPeerId: alice.peerId,
        recipientAgreementPub: alice.agreementPublicKey,
        roomKey,
      },
      otherRoot.privateKey,
      rng
    );
    expect(openKeyGrant(forgedGrant, alice, root.publicKey)).toEqual({
      ok: false,
      reason: 'BAD_SIGNATURE',
    });

    // Tampered ciphertext -> BAD_SIGNATURE (issuerSig covers ciphertext)
    const tamperedCt = grantBytes.slice();
    tamperedCt[110] ^= 0x01;
    expect(openKeyGrant(tamperedCt, alice, root.publicKey)).toEqual({
      ok: false,
      reason: 'BAD_SIGNATURE',
    });

    // Re-sign tampered ciphertext with root key -> AEAD open still fails (DECRYPT_FAILED)
    const reSignedTampered = tamperedCt.slice();
    const newSig = ed25519SignWithDomain(
      root.privateKey,
      DOMAIN_LABELS.KEYGRANT,
      reSignedTampered.subarray(0, 150)
    );
    reSignedTampered.set(newSig, 150);
    expect(openKeyGrant(reSignedTampered, alice, root.publicKey)).toEqual({
      ok: false,
      reason: 'DECRYPT_FAILED',
    });
  });
});
