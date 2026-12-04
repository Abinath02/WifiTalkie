import cryptoVectors from '../../../../spec/vectors/crypto.json';
import {
  createKeyGrant,
  decodeJoinRequest,
  decodeJoinRequestText,
  deviceIdentityFromSeeds,
  encodeJoinRequest,
  encodeJoinRequestText,
  issueCert,
  issueRevocation,
  openKeyGrant,
  teamRootFromSeed,
  verifyCert,
  verifyRevocation,
  type MemberRoleValue,
} from '../../identity';
import {
  PacketFlags,
  PacketType,
  bytesToHex,
  hexToBytes,
  type AudioCodecValue,
  type FloorActionValue,
  type FloorPriorityValue,
} from '../../protocol';
import {
  RoomKeyring,
  buildPacketNonce,
  derivePacketSubkey,
  exportBackup,
  importBackup,
  openPacket,
  sealPacket,
  type RandomSource,
} from '../index';

function createQueuedRng(chunks: Uint8Array[]): RandomSource {
  let idx = 0;
  return {
    bytes(n: number): Uint8Array {
      const next = chunks[idx];
      idx += 1;
      if (!next || next.byteLength !== n) {
        throw new Error(`Queued RNG mismatch: expected ${n} bytes`);
      }
      return next.slice();
    },
  };
}

describe('spec/vectors/crypto.json (independent Node crypto cross-implementation check)', () => {
  const root = teamRootFromSeed(hexToBytes(cryptoVectors.identities.rootSeedHex));
  const member = deviceIdentityFromSeeds(
    hexToBytes(cryptoVectors.identities.memberSigningSeedHex),
    hexToBytes(cryptoVectors.identities.memberAgreementSeedHex)
  );

  it('reproduces Ed25519/X25519 public keys, teamId, peerId, and senderShortId byte-for-byte', () => {
    expect(bytesToHex(root.publicKey)).toBe(cryptoVectors.identities.rootPubHex);
    expect(bytesToHex(root.teamId)).toBe(cryptoVectors.identities.teamIdHex);
    expect(bytesToHex(member.signingPublicKey)).toBe(cryptoVectors.identities.memberSigningPubHex);
    expect(bytesToHex(member.agreementPublicKey)).toBe(
      cryptoVectors.identities.memberAgreementPubHex
    );
    expect(bytesToHex(member.peerId)).toBe(cryptoVectors.identities.memberPeerIdHex);
    expect(bytesToHex(member.senderShortId)).toBe(cryptoVectors.identities.memberSenderShortIdHex);
  });

  it('reproduces VOICE and FLOOR HKDF subkeys, nonces, and sealed AEAD packets byte-for-byte and opens them', () => {
    const roomKey = hexToBytes(cryptoVectors.packetAead.roomKeyHex);
    const shortId = hexToBytes(cryptoVectors.packetAead.senderShortIdHex);
    const { roomId, keyEpoch, sessionId, voice, floor } = cryptoVectors.packetAead;

    const voiceSubkey = derivePacketSubkey(
      roomKey,
      PacketType.VOICE,
      roomId,
      keyEpoch,
      shortId,
      sessionId
    );
    expect(bytesToHex(voiceSubkey)).toBe(voice.subkeyHex);
    expect(bytesToHex(buildPacketNonce(voice.seq))).toBe(voice.nonceHex);

    const sealedVoice = sealPacket(
      {
        type: PacketType.VOICE,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: shortId,
          roomId,
          keyEpoch,
          sessionId,
        },
        seq: voice.seq,
        timestamp: voice.timestamp,
        codec: voice.codec as AudioCodecValue,
        payload: hexToBytes(voice.plaintextHex),
      },
      roomKey
    );
    expect(bytesToHex(sealedVoice)).toBe(voice.wireHex);

    const floorSubkey = derivePacketSubkey(
      roomKey,
      PacketType.FLOOR,
      roomId,
      keyEpoch,
      shortId,
      sessionId
    );
    expect(bytesToHex(floorSubkey)).toBe(floor.subkeyHex);
    expect(bytesToHex(buildPacketNonce(floor.seq))).toBe(floor.nonceHex);

    const sealedFloor = sealPacket(
      {
        type: PacketType.FLOOR,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: shortId,
          roomId,
          keyEpoch,
          sessionId,
        },
        action: floor.action as FloorActionValue,
        priority: floor.priority as FloorPriorityValue,
        floorSeq: floor.floorSeq,
        seq: floor.seq,
      },
      roomKey
    );
    expect(bytesToHex(sealedFloor)).toBe(floor.wireHex);

    // Open both Node-generated packets via RoomKeyring + openPacket
    const keyring = new RoomKeyring();
    keyring.setKey(roomId, keyEpoch, roomKey);

    const openedVoice = openPacket(hexToBytes(voice.wireHex), keyring);
    expect(openedVoice.ok).toBe(true);
    if (openedVoice.ok && openedVoice.packet.type === PacketType.VOICE) {
      expect(bytesToHex(openedVoice.packet.payload)).toBe(voice.plaintextHex);
    }

    const openedFloor = openPacket(hexToBytes(floor.wireHex), keyring);
    expect(openedFloor.ok).toBe(true);
    if (openedFloor.ok && openedFloor.packet.type === PacketType.FLOOR) {
      expect(openedFloor.packet.action).toBe(floor.action);
      expect(openedFloor.packet.floorSeq).toBe(floor.floorSeq);
    }
  });

  it('reproduces and verifies the Member Certificate byte-for-byte', () => {
    const certVec = cryptoVectors.certificate;
    const issued = issueCert(
      {
        teamId: root.teamId,
        signingPub: member.signingPublicKey,
        agreementPub: member.agreementPublicKey,
        role: certVec.role as MemberRoleValue,
        issuedAt: certVec.issuedAt,
        notAfter: certVec.notAfter,
        name: certVec.name,
      },
      root.privateKey
    );

    expect(bytesToHex(issued)).toBe(certVec.wireHex);

    const verified = verifyCert(hexToBytes(certVec.wireHex), root.publicKey, certVec.issuedAt + 10);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.cert.name).toBe(certVec.name);
      expect(verified.cert.role).toBe(certVec.role);
      expect(bytesToHex(verified.cert.signature)).toBe(certVec.signatureHex);
    }
  });

  it('reproduces and verifies the Revocation Record byte-for-byte', () => {
    const revVec = cryptoVectors.revocation;
    const issued = issueRevocation(
      {
        teamId: root.teamId,
        revokedPeerId: hexToBytes(revVec.revokedPeerIdHex),
        revSeq: revVec.revSeq,
        issuedAt: revVec.issuedAt,
      },
      root.privateKey
    );
    expect(bytesToHex(issued)).toBe(revVec.wireHex);

    const verified = verifyRevocation(hexToBytes(revVec.wireHex), root.publicKey);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.record.revSeq).toBe(revVec.revSeq);
      expect(bytesToHex(verified.record.signature)).toBe(revVec.signatureHex);
    }
  });

  it('reproduces and opens the KeyGrant byte-for-byte', () => {
    const kgVec = cryptoVectors.keyGrant;
    const rng = createQueuedRng([]);
    const created = createKeyGrant(
      {
        teamId: root.teamId,
        roomId: kgVec.roomId,
        keyEpoch: kgVec.keyEpoch,
        recipientPeerId: member.peerId,
        recipientAgreementPub: member.agreementPublicKey,
        roomKey: hexToBytes(kgVec.roomKeyHex),
      },
      root.privateKey,
      rng,
      hexToBytes(kgVec.ephemeralPrivHex)
    );
    expect(bytesToHex(created)).toBe(kgVec.wireHex);

    const opened = openKeyGrant(hexToBytes(kgVec.wireHex), member, root.publicKey);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(bytesToHex(opened.grant.roomKey)).toBe(kgVec.roomKeyHex);
      expect(opened.grant.roomId).toBe(kgVec.roomId);
      expect(opened.grant.keyEpoch).toBe(kgVec.keyEpoch);
    }
  });

  it('reproduces and imports the WTB1 admin backup byte-for-byte', async () => {
    const bVec = cryptoVectors.backup;
    const rng = createQueuedRng([hexToBytes(bVec.saltHex), hexToBytes(bVec.nonceHex)]);
    const exported = await exportBackup(
      hexToBytes(bVec.rootPrivateKeyHex),
      bVec.passphrase,
      rng,
      bVec.params
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      throw new Error(`Unexpected backup export error: ${exported.reason}`);
    }
    expect(bytesToHex(exported.data)).toBe(bVec.wireHex);

    const imported = await importBackup(hexToBytes(bVec.wireHex), bVec.passphrase);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(bytesToHex(imported.rootPrivateKey)).toBe(bVec.rootPrivateKeyHex);
      expect(imported.params).toEqual(bVec.params);
    }
  });

  it('reproduces and verifies the JoinRequest (binary and WTREQ1 text) byte-for-byte', () => {
    const jrVec = cryptoVectors.joinRequest;
    const encoded = encodeJoinRequest(member, jrVec.name);
    expect(bytesToHex(encoded)).toBe(jrVec.wireHex);
    expect(encodeJoinRequestText(encoded)).toBe(jrVec.text);

    const decoded = decodeJoinRequest(hexToBytes(jrVec.wireHex));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.request.name).toBe(jrVec.name);
      expect(bytesToHex(decoded.request.signingPub)).toBe(
        cryptoVectors.identities.memberSigningPubHex
      );
      expect(bytesToHex(decoded.request.agreementPub)).toBe(
        cryptoVectors.identities.memberAgreementPubHex
      );
      expect(bytesToHex(decoded.request.signature)).toBe(jrVec.signatureHex);
    }

    const decodedText = decodeJoinRequestText(jrVec.text);
    expect(decodedText.ok).toBe(true);
    if (decodedText.ok) {
      expect(decodedText.request.name).toBe(jrVec.name);
    }
  });
});
