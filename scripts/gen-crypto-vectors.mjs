import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Independent cross-implementation test vector generator.
 * Uses ONLY Node.js built-in `node:crypto` (OpenSSL) — zero imports from `src/core` or `@noble/*`.
 * Not part of the app bundle.
 */

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function ed25519FromSeed(seedBuf) {
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seedBuf]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubKey = crypto.createPublicKey(privKey);
  const spki = pubKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  return { privKey, pubKey, rawPub };
}

function x25519FromSeed(seedBuf) {
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, seedBuf]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubKey = crypto.createPublicKey(privKey);
  const spki = pubKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  return { privKey, pubKey, rawPub };
}

function x25519PubFromRaw(rawPub) {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, rawPub]),
    format: 'der',
    type: 'spki',
  });
}

function u16be(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function aes256GcmSeal(key, nonce, plaintext, aad) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ct, tag, combined: Buffer.concat([ct, tag]) };
}

function ed25519SignDomain(privKey, label, payload) {
  const msg = Buffer.concat([Buffer.from(label, 'ascii'), payload]);
  return crypto.sign(null, msg, privKey);
}

// ---------------------------------------------------------------------------
// 1. Fixed keys
// ---------------------------------------------------------------------------
const rootSeed = Buffer.from(
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  'hex'
);
const memberSignSeed = Buffer.from(
  '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f',
  'hex'
);
const memberAgreeSeed = Buffer.from(
  '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f',
  'hex'
);
const ephAgreeSeed = Buffer.from(
  '606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f',
  'hex'
);
const roomKey = Buffer.from(
  '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f',
  'hex'
);

const root = ed25519FromSeed(rootSeed);
const teamId = sha256(root.rawPub);

const memberSign = ed25519FromSeed(memberSignSeed);
const memberAgree = x25519FromSeed(memberAgreeSeed);
const peerId = sha256(memberSign.rawPub);
const senderShortId = peerId.subarray(0, 8);

// ---------------------------------------------------------------------------
// 2. Packet AEAD (VOICE & FLOOR)
// ---------------------------------------------------------------------------
const pktRoomId = 42;
const pktKeyEpoch = 3;
const pktSessionId = 0x11223344;

// VOICE
const voiceSeq = 7;
const voiceTimestamp = 2240;
const voiceCodec = 1;
const voicePlaintext = Buffer.from('deadbeefcafebabe', 'hex');
const voiceInfo = Buffer.concat([
  Buffer.from('WT1/pkt', 'ascii'),
  Buffer.from([1]),
  u32be(pktRoomId),
  Buffer.from([pktKeyEpoch]),
  senderShortId,
  u32be(pktSessionId),
]);
const voiceSubkey = Buffer.from(crypto.hkdfSync('sha256', roomKey, Buffer.alloc(0), voiceInfo, 32));
const voiceNonce = Buffer.concat([Buffer.alloc(8), u32be(voiceSeq)]);
const voiceAad = Buffer.concat([
  Buffer.from([0x57, 1, 1, 1]), // magic, version, VOICE, SECURE
  senderShortId,
  u32be(pktRoomId),
  Buffer.from([pktKeyEpoch]),
  u32be(pktSessionId),
  u32be(voiceSeq),
  u32be(voiceTimestamp),
  Buffer.from([voiceCodec]),
  u16be(voicePlaintext.length),
]);
const voiceSealed = aes256GcmSeal(voiceSubkey, voiceNonce, voicePlaintext, voiceAad);
const voiceWire = Buffer.concat([voiceAad, voiceSealed.combined]);

// FLOOR
const floorAction = 1; // START
const floorPriority = 1; // SUPERVISOR
const floorSeq = 5;
const floorCtrlSeq = 9;
const floorInfo = Buffer.concat([
  Buffer.from('WT1/pkt', 'ascii'),
  Buffer.from([2]),
  u32be(pktRoomId),
  Buffer.from([pktKeyEpoch]),
  senderShortId,
  u32be(pktSessionId),
]);
const floorSubkey = Buffer.from(crypto.hkdfSync('sha256', roomKey, Buffer.alloc(0), floorInfo, 32));
const floorNonce = Buffer.concat([Buffer.alloc(8), u32be(floorCtrlSeq)]);
const floorAad = Buffer.concat([
  Buffer.from([0x57, 1, 2, 1]), // magic, version, FLOOR, SECURE
  senderShortId,
  u32be(pktRoomId),
  Buffer.from([pktKeyEpoch]),
  u32be(pktSessionId),
  Buffer.from([floorAction, floorPriority]),
  u16be(floorSeq),
  u32be(floorCtrlSeq),
]);
const floorSealed = aes256GcmSeal(floorSubkey, floorNonce, Buffer.alloc(0), floorAad);
const floorWire = Buffer.concat([floorAad, floorSealed.tag]);

// ---------------------------------------------------------------------------
// 3. Member Certificate
// ---------------------------------------------------------------------------
const certRole = 1; // supervisor
const certIssuedAt = 1700000000;
const certNotAfter = 1800000000;
const certName = 'Alpha-1';
const certNameBytes = Buffer.from(certName, 'utf8');
const certPrefix = Buffer.concat([
  Buffer.from([1]), // version
  teamId,
  memberSign.rawPub,
  memberAgree.rawPub,
  Buffer.from([certRole]),
  u32be(certIssuedAt),
  u32be(certNotAfter),
  Buffer.from([certNameBytes.length]),
  certNameBytes,
]);
const certSig = ed25519SignDomain(root.privKey, 'WT1/cert', certPrefix);
const certWire = Buffer.concat([certPrefix, certSig]);

// ---------------------------------------------------------------------------
// 4. Revocation Record
// ---------------------------------------------------------------------------
const revSeq = 1;
const revIssuedAt = 1700000500;
const revPrefix = Buffer.concat([
  Buffer.from([1]),
  teamId,
  peerId,
  u32be(revSeq),
  u32be(revIssuedAt),
]);
const revSig = ed25519SignDomain(root.privKey, 'WT1/revoke', revPrefix);
const revWire = Buffer.concat([revPrefix, revSig]);

// ---------------------------------------------------------------------------
// 5. KeyGrant (fixed ephemeral X25519 key)
// ---------------------------------------------------------------------------
const eph = x25519FromSeed(ephAgreeSeed);
const sharedSecret = crypto.diffieHellman({
  privateKey: eph.privKey,
  publicKey: x25519PubFromRaw(memberAgree.rawPub),
});
const keywrapSalt = Buffer.concat([eph.rawPub, memberAgree.rawPub]);
const keywrapOkm = Buffer.from(
  crypto.hkdfSync('sha256', sharedSecret, keywrapSalt, Buffer.from('WT1/keywrap', 'ascii'), 44)
);
const keywrapKey = keywrapOkm.subarray(0, 32);
const keywrapNonce = keywrapOkm.subarray(32, 44);
const keyGrantAad = Buffer.concat([teamId, u32be(pktRoomId), Buffer.from([pktKeyEpoch]), peerId]);
const keyGrantSealed = aes256GcmSeal(keywrapKey, keywrapNonce, roomKey, keyGrantAad);
const keyGrantPrefix = Buffer.concat([
  Buffer.from([1]),
  keyGrantAad,
  eph.rawPub,
  keyGrantSealed.combined,
]);
const keyGrantSig = ed25519SignDomain(root.privKey, 'WT1/keygrant', keyGrantPrefix);
const keyGrantWire = Buffer.concat([keyGrantPrefix, keyGrantSig]);

// ---------------------------------------------------------------------------
// 6. Admin Root-Key Backup (tiny scrypt params for fast cross-impl tests)
// ---------------------------------------------------------------------------
const backupPassphrase = 'tactical-field-passphrase-01';
const backupLog2N = 10; // N = 1024 (tiny for test vectors)
const backupR = 8;
const backupP = 1;
const backupSalt = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaabacadaeaf', 'hex');
const backupNonce = Buffer.from('b0b1b2b3b4b5b6b7b8b9babb', 'hex');
const normalizedPassUtf8 = Buffer.from(backupPassphrase.normalize('NFKC'), 'utf8');
const scryptOut = crypto.scryptSync(normalizedPassUtf8, backupSalt, 32, {
  N: 1 << backupLog2N,
  r: backupR,
  p: backupP,
});
const backupEncKey = Buffer.from(
  crypto.hkdfSync('sha256', scryptOut, backupSalt, Buffer.from('WT1/backup', 'ascii'), 32)
);
const backupHeader = Buffer.concat([
  Buffer.from('WTB1', 'ascii'),
  Buffer.from([1, backupLog2N, backupR, backupP]),
  backupSalt,
  backupNonce,
]);
const backupSealed = aes256GcmSeal(backupEncKey, backupNonce, rootSeed, backupHeader);
const backupWire = Buffer.concat([backupHeader, backupSealed.combined]);

// ---------------------------------------------------------------------------
// 6b. Admin Root-Key Backup, kdfId 2 (recovery code)
//     Independent re-implementation: Crockford base32 via BigInt and CRC-10/ATM via
//     polynomial long division over a bit array (no shared code with src/core).
// ---------------------------------------------------------------------------
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function crc10AtmLongDivision(buf) {
  const bits = [];
  for (const byte of buf) {
    for (let i = 7; i >= 0; i -= 1) {
      bits.push((byte >> i) & 1);
    }
  }
  for (let i = 0; i < 10; i += 1) {
    bits.push(0);
  }
  // x^10 + x^9 + x^5 + x^4 + x + 1 (CRC-10/ATM, 0x233 with implicit x^10)
  const poly = [1, 1, 0, 0, 0, 1, 1, 0, 0, 1, 1];
  for (let i = 0; i + poly.length <= bits.length; i += 1) {
    if (bits[i] === 1) {
      for (let j = 0; j < poly.length; j += 1) {
        bits[i + j] ^= poly[j];
      }
    }
  }
  let rem = 0;
  for (let i = bits.length - 10; i < bits.length; i += 1) {
    rem = (rem << 1) | bits[i];
  }
  return rem;
}

function recoveryCodeText(buf16) {
  const n = BigInt(`0x${buf16.toString('hex')}`) << 2n; // 128 bits + 2 zero pad bits = 130 bits
  let chars = '';
  for (let i = 25; i >= 0; i -= 1) {
    chars += CROCKFORD[Number((n >> BigInt(5 * i)) & 31n)];
  }
  const crc = crc10AtmLongDivision(buf16);
  chars += CROCKFORD[(crc >> 5) & 31] + CROCKFORD[crc & 31];
  return chars.match(/.{4}/g).join('-');
}

const crc10Check = crc10AtmLongDivision(Buffer.from('123456789', 'ascii'));
if (crc10Check !== 0x199) {
  throw new Error(`CRC-10/ATM self-check failed: ${crc10Check.toString(16)}`);
}

const rcCode = Buffer.from('c0c1c2c3c4c5c6c7c8c9cacbcccdcecf', 'hex');
const rcSalt = Buffer.from('d0d1d2d3d4d5d6d7d8d9dadbdcdddedf', 'hex');
const rcNonce = Buffer.from('e0e1e2e3e4e5e6e7e8e9eaeb', 'hex');
const rcText = recoveryCodeText(rcCode);
const rcCrc = crc10AtmLongDivision(rcCode);
const rcInfo = Buffer.concat([Buffer.from('WT1/backup', 'ascii'), Buffer.from([2])]);
const rcEncKey = Buffer.from(crypto.hkdfSync('sha256', rcCode, rcSalt, rcInfo, 32));
const rcHeader = Buffer.concat([
  Buffer.from('WTB1', 'ascii'),
  Buffer.from([2, 0, 0, 0]),
  rcSalt,
  rcNonce,
]);
const rcSealed = aes256GcmSeal(rcEncKey, rcNonce, rootSeed, rcHeader);
const rcWire = Buffer.concat([rcHeader, rcSealed.combined]);
// Single-character typo: replace the 6th symbol (index 6 in the dashed text) with the next symbol.
const rcTypoChars = rcText.split('');
rcTypoChars[6] = CROCKFORD[(CROCKFORD.indexOf(rcTypoChars[6]) + 1) % 32];
const rcTypoText = rcTypoChars.join('');

// ---------------------------------------------------------------------------
// 7. JoinRequest (proof of possession signed by member's Ed25519 key)
// ---------------------------------------------------------------------------
const joinReqName = 'Alpha-1';
const joinReqNameBytes = Buffer.from(joinReqName, 'utf8');
const joinReqPrefix = Buffer.concat([
  Buffer.from([1]), // version
  memberSign.rawPub,
  memberAgree.rawPub,
  Buffer.from([joinReqNameBytes.length]),
  joinReqNameBytes,
]);
const joinReqSig = ed25519SignDomain(memberSign.privKey, 'WT1/joinreq', joinReqPrefix);
const joinReqWire = Buffer.concat([joinReqPrefix, joinReqSig]);
const joinReqText = `WTREQ1:${joinReqWire.toString('base64url')}`;

// ---------------------------------------------------------------------------
// Emit spec/vectors/crypto.json
// ---------------------------------------------------------------------------
const output = {
  _comment:
    'Cross-implementation cryptographic test vectors generated by scripts/gen-crypto-vectors.mjs using ONLY Node.js built-in crypto (OpenSSL) with fixed keys and nonces, completely independent of the @noble-based TypeScript implementation under test.',
  version: 1,
  identities: {
    rootSeedHex: rootSeed.toString('hex'),
    rootPubHex: root.rawPub.toString('hex'),
    teamIdHex: teamId.toString('hex'),
    memberSigningSeedHex: memberSignSeed.toString('hex'),
    memberSigningPubHex: memberSign.rawPub.toString('hex'),
    memberAgreementSeedHex: memberAgreeSeed.toString('hex'),
    memberAgreementPubHex: memberAgree.rawPub.toString('hex'),
    memberPeerIdHex: peerId.toString('hex'),
    memberSenderShortIdHex: senderShortId.toString('hex'),
  },
  packetAead: {
    roomKeyHex: roomKey.toString('hex'),
    roomId: pktRoomId,
    keyEpoch: pktKeyEpoch,
    senderShortIdHex: senderShortId.toString('hex'),
    sessionId: pktSessionId,
    voice: {
      seq: voiceSeq,
      timestamp: voiceTimestamp,
      codec: voiceCodec,
      plaintextHex: voicePlaintext.toString('hex'),
      infoHex: voiceInfo.toString('hex'),
      subkeyHex: voiceSubkey.toString('hex'),
      nonceHex: voiceNonce.toString('hex'),
      aadHex: voiceAad.toString('hex'),
      ciphertextHex: voiceSealed.ct.toString('hex'),
      tagHex: voiceSealed.tag.toString('hex'),
      wireHex: voiceWire.toString('hex'),
    },
    floor: {
      action: floorAction,
      priority: floorPriority,
      floorSeq,
      seq: floorCtrlSeq,
      infoHex: floorInfo.toString('hex'),
      subkeyHex: floorSubkey.toString('hex'),
      nonceHex: floorNonce.toString('hex'),
      aadHex: floorAad.toString('hex'),
      tagHex: floorSealed.tag.toString('hex'),
      wireHex: floorWire.toString('hex'),
    },
  },
  certificate: {
    role: certRole,
    issuedAt: certIssuedAt,
    notAfter: certNotAfter,
    name: certName,
    signatureHex: certSig.toString('hex'),
    wireHex: certWire.toString('hex'),
  },
  revocation: {
    revokedPeerIdHex: peerId.toString('hex'),
    revSeq,
    issuedAt: revIssuedAt,
    signatureHex: revSig.toString('hex'),
    wireHex: revWire.toString('hex'),
  },
  keyGrant: {
    roomId: pktRoomId,
    keyEpoch: pktKeyEpoch,
    roomKeyHex: roomKey.toString('hex'),
    ephemeralPrivHex: ephAgreeSeed.toString('hex'),
    ephemeralPubHex: eph.rawPub.toString('hex'),
    sharedSecretHex: sharedSecret.toString('hex'),
    wrapKeyHex: keywrapKey.toString('hex'),
    wrapNonceHex: keywrapNonce.toString('hex'),
    aadHex: keyGrantAad.toString('hex'),
    ciphertextHex: keyGrantSealed.combined.toString('hex'),
    issuerSigHex: keyGrantSig.toString('hex'),
    wireHex: keyGrantWire.toString('hex'),
  },
  backup: {
    rootPrivateKeyHex: rootSeed.toString('hex'),
    passphrase: backupPassphrase,
    params: {
      log2N: backupLog2N,
      r: backupR,
      p: backupP,
    },
    saltHex: backupSalt.toString('hex'),
    nonceHex: backupNonce.toString('hex'),
    scryptOutHex: scryptOut.toString('hex'),
    encKeyHex: backupEncKey.toString('hex'),
    headerHex: backupHeader.toString('hex'),
    wireHex: backupWire.toString('hex'),
  },
  backupRecoveryCode: {
    rootPrivateKeyHex: rootSeed.toString('hex'),
    crc10AtmCheck123456789: crc10Check,
    recoveryCodeHex: rcCode.toString('hex'),
    crc10: rcCrc,
    recoveryCodeText: rcText,
    typoText: rcTypoText,
    saltHex: rcSalt.toString('hex'),
    nonceHex: rcNonce.toString('hex'),
    hkdfInfoHex: rcInfo.toString('hex'),
    encKeyHex: rcEncKey.toString('hex'),
    headerHex: rcHeader.toString('hex'),
    wireHex: rcWire.toString('hex'),
  },
  joinRequest: {
    name: joinReqName,
    signatureHex: joinReqSig.toString('hex'),
    wireHex: joinReqWire.toString('hex'),
    text: joinReqText,
  },
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, '../spec/vectors/crypto.json');
fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
console.log(`Wrote ${outPath}`);

// ---------------------------------------------------------------------------
// 8. Signed Chat Log Chain + Sync Frame Vectors (spec/vectors/log.json)
//    Derived independently from docs/LOG_AND_SYNC.md using ONLY Node crypto.
// ---------------------------------------------------------------------------
function buildLogEntry({ roomId, authorPeerId, seq, prevHash, claimedAt, text, signingPrivKey }) {
  const payload = Buffer.from(text, 'utf8');
  const unsigned = Buffer.concat([
    Buffer.from([1, 1]), // version = 1, kind = 1 (CHAT_TEXT)
    u32be(roomId),
    authorPeerId,
    u32be(seq),
    prevHash,
    u32be(claimedAt),
    u16be(payload.length),
    payload,
  ]);
  if (unsigned.length !== 80 + payload.length) {
    throw new Error(`Expected unsigned length ${80 + payload.length}, got ${unsigned.length}`);
  }
  const entryHash = sha256(unsigned);
  const signature = ed25519SignDomain(signingPrivKey, 'WT1/entry', unsigned);
  const wire = Buffer.concat([unsigned, signature]);
  return {
    version: 1,
    kind: 1,
    roomId,
    authorPeerIdHex: authorPeerId.toString('hex'),
    seq,
    prevHashHex: prevHash.toString('hex'),
    claimedAt,
    text,
    payloadHex: payload.toString('hex'),
    unsignedHex: unsigned.toString('hex'),
    entryHashHex: entryHash.toString('hex'),
    signatureHex: signature.toString('hex'),
    wireHex: wire.toString('hex'),
    _hash: entryHash,
    _wire: wire,
  };
}

function wrapSyncFrame(type, body) {
  return Buffer.concat([Buffer.from([type, 1]), u32be(body.length), body]);
}

const logRoomId = 7;
const zeroHash = Buffer.alloc(32);

const e1 = buildLogEntry({
  roomId: logRoomId,
  authorPeerId: peerId,
  seq: 1,
  prevHash: zeroHash,
  claimedAt: 1700001000,
  text: 'Check-in Alpha-1',
  signingPrivKey: memberSign.privKey,
});
const e2 = buildLogEntry({
  roomId: logRoomId,
  authorPeerId: peerId,
  seq: 2,
  prevHash: e1._hash,
  claimedAt: 1700001015,
  text: 'Perimeter clear \u2713',
  signingPrivKey: memberSign.privKey,
});
const e3 = buildLogEntry({
  roomId: logRoomId,
  authorPeerId: peerId,
  seq: 3,
  prevHash: e2._hash,
  claimedAt: 1700001030,
  text: 'Moving to sector 2',
  signingPrivKey: memberSign.privKey,
});

// Forged variants:
// 1) 1-bit flip in entry 1's signature -> decodes structurally, fails Ed25519 verify.
const forgedSigWire = Buffer.from(e1._wire);
forgedSigWire[forgedSigWire.length - 1] ^= 0x01;
// 2) 1-byte tamper in entry 2's payload -> breaks chain link to entry 3 AND fails entry 2 verify.
const forgedMiddleWire = Buffer.from(e2._wire);
forgedMiddleWire[80] ^= 0x01;

// Sync frames derived directly from LOG_AND_SYNC.md offset/size tables:
// SUMMARY (type = 1)
const certHash = sha256(certWire);
const summaryBody = Buffer.concat([
  teamId,
  u16be(1), // dirCount
  peerId,
  certHash,
  u16be(1), // revCount
  peerId,
  u32be(revSeq),
  u16be(1), // streamCount
  u32be(logRoomId),
  peerId,
  u32be(3), // head
  e3._hash, // headHash
  u32be(3), // maxSeq
  Buffer.from([0]), // more = 0
]);
const summaryFrame = wrapSyncFrame(1, summaryBody);

// WANT (type = 2)
const wantBody = Buffer.concat([
  u16be(1), // dirWantCount
  peerId,
  u16be(1), // revWantCount
  peerId,
  u32be(revSeq),
  u16be(1), // streamWantCount
  u32be(logRoomId),
  peerId,
  u32be(1), // fromSeq
  u16be(512), // maxCount
]);
const wantFrame = wrapSyncFrame(2, wantBody);

// ENTRIES (type = 4) carrying entries 1..3 with more = 0
const entriesBody = Buffer.concat([
  u16be(3), // count
  u16be(e1._wire.length),
  e1._wire,
  u16be(e2._wire.length),
  e2._wire,
  u16be(e3._wire.length),
  e3._wire,
  Buffer.from([0]), // more = 0
]);
const entriesFrame = wrapSyncFrame(4, entriesBody);

const stripInternal = ({ _hash, _wire, ...rest }) => rest;

const logVectors = {
  _comment:
    'Independent signed chat log and delta-sync frame test vectors generated by scripts/gen-crypto-vectors.mjs using ONLY Node.js built-in crypto (OpenSSL) from docs/LOG_AND_SYNC.md.',
  version: 1,
  identities: {
    rootSeedHex: rootSeed.toString('hex'),
    rootPubHex: root.rawPub.toString('hex'),
    teamIdHex: teamId.toString('hex'),
    authorSigningSeedHex: memberSignSeed.toString('hex'),
    authorSigningPubHex: memberSign.rawPub.toString('hex'),
    authorPeerIdHex: peerId.toString('hex'),
    authorCertWireHex: certWire.toString('hex'),
    authorCertHashHex: certHash.toString('hex'),
  },
  chain: [stripInternal(e1), stripInternal(e2), stripInternal(e3)],
  forged: {
    badSignatureWireHex: forgedSigWire.toString('hex'),
    tamperedMiddleWireHex: forgedMiddleWire.toString('hex'),
  },
  frames: {
    summary: {
      type: 1,
      version: 1,
      teamIdHex: teamId.toString('hex'),
      dirItems: [{ peerIdHex: peerId.toString('hex'), certHashHex: certHash.toString('hex') }],
      revItems: [{ revokedPeerIdHex: peerId.toString('hex'), revSeq }],
      streamItems: [
        {
          roomId: logRoomId,
          authorHex: peerId.toString('hex'),
          head: 3,
          headHashHex: e3._hash.toString('hex'),
          maxSeq: 3,
        },
      ],
      more: false,
      bodyHex: summaryBody.toString('hex'),
      frameHex: summaryFrame.toString('hex'),
    },
    want: {
      type: 2,
      version: 1,
      dirWantsHex: [peerId.toString('hex')],
      revWants: [{ revokedPeerIdHex: peerId.toString('hex'), revSeq }],
      streamWants: [
        {
          roomId: logRoomId,
          authorHex: peerId.toString('hex'),
          fromSeq: 1,
          maxCount: 512,
        },
      ],
      bodyHex: wantBody.toString('hex'),
      frameHex: wantFrame.toString('hex'),
    },
    entries: {
      type: 4,
      version: 1,
      count: 3,
      more: false,
      bodyHex: entriesBody.toString('hex'),
      frameHex: entriesFrame.toString('hex'),
    },
  },
};

const logOutPath = path.resolve(__dirname, '../spec/vectors/log.json');
fs.writeFileSync(logOutPath, `${JSON.stringify(logVectors, null, 2)}\n`, 'utf8');
console.log(`Wrote ${logOutPath}`);

// ---------------------------------------------------------------------------
// 9. Authenticated Encrypted Session Channel Vectors (spec/vectors/session.json)
//    Derived independently from docs/SESSION.md using ONLY Node crypto.
// ---------------------------------------------------------------------------
function wrapSessionFrame(type, body) {
  return Buffer.concat([Buffer.from([type, 1]), u32be(body.length), body]);
}

// Initiator reuses existing fixed certWire (Alpha-1, memberSign, memberAgree).
// Responder uses a second fixed keypair (Bravo-2) signed by the same team root.
const respSignSeed = Buffer.from(
  'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  'hex'
);
const respAgreeSeed = Buffer.from(
  'c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf',
  'hex'
);
const respSign = ed25519FromSeed(respSignSeed);
const respAgree = x25519FromSeed(respAgreeSeed);
const respPeerId = sha256(respSign.rawPub);

const respCertRole = 0; // member
const respCertIssuedAt = 1700000100;
const respCertNotAfter = 1800000000;
const respCertName = 'Bravo-2';
const respCertNameBytes = Buffer.from(respCertName, 'utf8');
const respCertPrefix = Buffer.concat([
  Buffer.from([1]),
  teamId,
  respSign.rawPub,
  respAgree.rawPub,
  Buffer.from([respCertRole]),
  u32be(respCertIssuedAt),
  u32be(respCertNotAfter),
  Buffer.from([respCertNameBytes.length]),
  respCertNameBytes,
]);
const respCertSig = ed25519SignDomain(root.privKey, 'WT1/cert', respCertPrefix);
const respCertWire = Buffer.concat([respCertPrefix, respCertSig]);

// Fixed ephemeral X25519 private keys & 32-byte nonces
const hsEphPrivI = Buffer.from(
  'e0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fafbfcfdfeff',
  'hex'
);
const hsEphPrivR = Buffer.from(
  'd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeef',
  'hex'
);
const hsNonceI = Buffer.from(
  '1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30',
  'hex'
);
const hsNonceR = Buffer.from(
  '5152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f70',
  'hex'
);
const hsNowSec = 1700002000;

const hsEphI = x25519FromSeed(hsEphPrivI);
const hsEphR = x25519FromSeed(hsEphPrivR);

// HS1 (type = 16): version(1) | teamId(32) | ephPubI(32) | nonceI(32) = 97 B body
const hs1Body = Buffer.concat([Buffer.from([1]), teamId, hsEphI.rawPub, hsNonceI]);
const hs1Frame = wrapSessionFrame(16, hs1Body);

// HS2 (type = 17): ephPubR(32) | nonceR(32) | certLenR(2) | certR | sigR(64)
const hs2Prefix = Buffer.concat([
  hsEphR.rawPub,
  hsNonceR,
  u16be(respCertWire.length),
  respCertWire,
]);
const hsH2 = sha256(Buffer.concat([hs1Body, hs2Prefix]));
const hsSigR = ed25519SignDomain(respSign.privKey, 'WT1/hs-r', hsH2);
const hs2Body = Buffer.concat([hs2Prefix, hsSigR]);
const hs2Frame = wrapSessionFrame(17, hs2Body);

// HS3 (type = 18): certLenI(2) | certI | sigI(64)
const hs3Prefix = Buffer.concat([u16be(certWire.length), certWire]);
const hsH3 = sha256(Buffer.concat([hs1Body, hs2Body, hs3Prefix]));
const hsSigI = ed25519SignDomain(memberSign.privKey, 'WT1/hs-i', hsH3);
const hs3Body = Buffer.concat([hs3Prefix, hsSigI]);
const hs3Frame = wrapSessionFrame(18, hs3Body);

// Shared secret & HKDF session keys
const hsShared = crypto.diffieHellman({
  privateKey: hsEphI.privKey,
  publicKey: hsEphR.pubKey,
});
const hsSharedMirror = crypto.diffieHellman({
  privateKey: hsEphR.privKey,
  publicKey: hsEphI.pubKey,
});
if (!hsShared.equals(hsSharedMirror)) {
  throw new Error('X25519 shared secret mismatch in session vector generator');
}
const hsKeyMaterial = Buffer.from(
  crypto.hkdfSync('sha256', hsShared, hsH3, Buffer.from('WT1/hs-keys', 'ascii'), 64)
);
const kI2R = hsKeyMaterial.subarray(0, 32);
const kR2I = hsKeyMaterial.subarray(32, 64);

function buildRecordVector(key, counter, flag, chunk) {
  const plaintext = Buffer.concat([Buffer.from([flag]), chunk]);
  const bodyLen = plaintext.length + 16;
  const header = Buffer.concat([Buffer.from([19, 1]), u32be(bodyLen)]);
  const nonce = Buffer.concat([Buffer.alloc(8), u32be(counter)]);
  const sealed = aes256GcmSeal(key, nonce, plaintext, header);
  const frame = Buffer.concat([header, sealed.combined]);
  return {
    counter,
    flag,
    chunkLen: chunk.length,
    nonceHex: nonce.toString('hex'),
    aadHex: header.toString('hex'),
    frameHex: frame.toString('hex'),
  };
}

// Record 1: single-fragment message (Initiator -> Responder, counter 0)
const singleMsg = Buffer.from('Hello secure channel!', 'utf8');
const singleRec = buildRecordVector(kI2R, 0, 0, singleMsg);

// Record 2: two-fragment message (Initiator -> Responder, counters 1 and 2; 16,385 bytes)
const twoFragMsg = Buffer.alloc(16_385);
for (let i = 0; i < twoFragMsg.length; i += 1) {
  twoFragMsg[i] = (i * 31 + 7) & 0xff;
}
const twoFragRec0 = buildRecordVector(kI2R, 1, 1, twoFragMsg.subarray(0, 16_384));
const twoFragRec1 = buildRecordVector(kI2R, 2, 0, twoFragMsg.subarray(16_384));

// 4 malformed wire frames
const malformedBadVersion = Buffer.from(hs1Frame);
malformedBadVersion[1] = 2;
const malformedTruncatedHs1 = hs1Frame.subarray(0, hs1Frame.length - 1);
const malformedTrailingHs3 = Buffer.concat([hs3Frame, Buffer.from([0xff])]);
const malformedOversizedRecord = Buffer.concat([
  Buffer.from([19, 1]),
  u32be(16_402),
  Buffer.alloc(16_402),
]);

const sessionVectors = {
  _comment:
    'Independent session handshake and record-layer test vectors generated by scripts/gen-crypto-vectors.mjs using ONLY Node.js built-in crypto (OpenSSL) from docs/SESSION.md.',
  version: 1,
  nowSec: hsNowSec,
  identities: {
    rootPubHex: root.rawPub.toString('hex'),
    teamIdHex: teamId.toString('hex'),
    initiatorSigningSeedHex: memberSignSeed.toString('hex'),
    initiatorPeerIdHex: peerId.toString('hex'),
    initiatorCertWireHex: certWire.toString('hex'),
    responderSigningSeedHex: respSignSeed.toString('hex'),
    responderPeerIdHex: respPeerId.toString('hex'),
    responderCertWireHex: respCertWire.toString('hex'),
  },
  handshake: {
    ephPrivIHex: hsEphPrivI.toString('hex'),
    ephPubIHex: hsEphI.rawPub.toString('hex'),
    nonceIHex: hsNonceI.toString('hex'),
    ephPrivRHex: hsEphPrivR.toString('hex'),
    ephPubRHex: hsEphR.rawPub.toString('hex'),
    nonceRHex: hsNonceR.toString('hex'),
    hs1BodyHex: hs1Body.toString('hex'),
    hs1FrameHex: hs1Frame.toString('hex'),
    h2Hex: hsH2.toString('hex'),
    sigRHex: hsSigR.toString('hex'),
    hs2BodyHex: hs2Body.toString('hex'),
    hs2FrameHex: hs2Frame.toString('hex'),
    h3Hex: hsH3.toString('hex'),
    sigIHex: hsSigI.toString('hex'),
    hs3BodyHex: hs3Body.toString('hex'),
    hs3FrameHex: hs3Frame.toString('hex'),
    sharedSecretHex: hsShared.toString('hex'),
    kI2RHex: kI2R.toString('hex'),
    kR2IHex: kR2I.toString('hex'),
  },
  records: {
    singleFragment: {
      direction: 'I2R',
      messageHex: singleMsg.toString('hex'),
      ...singleRec,
    },
    twoFragment: {
      direction: 'I2R',
      messageHex: twoFragMsg.toString('hex'),
      frames: [twoFragRec0, twoFragRec1],
    },
  },
  malformed: [
    {
      name: 'hs1_bad_envelope_version',
      frameHex: malformedBadVersion.toString('hex'),
      expectReason: 'BAD_VERSION',
    },
    {
      name: 'hs1_truncated_by_1_byte',
      frameHex: malformedTruncatedHs1.toString('hex'),
      expectReason: 'BAD_LENGTH',
    },
    {
      name: 'hs3_trailing_byte',
      frameHex: malformedTrailingHs3.toString('hex'),
      expectReason: 'TRAILING_BYTES',
    },
    {
      name: 'record_oversized_body_16402',
      frameHex: malformedOversizedRecord.toString('hex'),
      expectReason: 'FRAME_TOO_LARGE',
    },
  ],
};

const sessionOutPath = path.resolve(__dirname, '../spec/vectors/session.json');
fs.writeFileSync(sessionOutPath, `${JSON.stringify(sessionVectors, null, 2)}\n`, 'utf8');
console.log(`Wrote ${sessionOutPath}`);

// ---------------------------------------------------------------------------
// 10. Independent randomized envelope & record vectors (spec/vectors/envelope_random.json)
// ---------------------------------------------------------------------------

/** Explicit deterministic Mulberry32 PRNG (no Math.random). */
function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randUint32(rng) {
  return Math.floor(rng() * 0x100000000) >>> 0;
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function randBytes(rng, len) {
  const buf = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = Math.floor(rng() * 256) & 0xff;
  }
  return buf;
}

function derivePktSubkeyNode(keyBuf, typeByte, rId, epoch, shortIdBuf, sessId) {
  const info = Buffer.concat([
    Buffer.from('WT1/pkt', 'ascii'),
    Buffer.from([typeByte & 0xff]),
    u32be(rId),
    Buffer.from([epoch & 0xff]),
    shortIdBuf,
    u32be(sessId),
  ]);
  return Buffer.from(crypto.hkdfSync('sha256', keyBuf, Buffer.alloc(0), info, 32));
}

function sealEnvelopeNode(params) {
  const subkey = derivePktSubkeyNode(
    params.roomKey,
    params.type === 'VOICE' ? 1 : 2,
    params.roomId,
    params.keyEpoch,
    params.senderShortId,
    params.sessionId
  );
  const nonce = Buffer.concat([Buffer.alloc(8), u32be(params.seq)]);

  if (params.type === 'VOICE') {
    const aad = Buffer.concat([
      Buffer.from([0x57, 1, 1, 1]),
      params.senderShortId,
      u32be(params.roomId),
      Buffer.from([params.keyEpoch & 0xff]),
      u32be(params.sessionId),
      u32be(params.seq),
      u32be(params.timestamp),
      Buffer.from([1]),
      u16be(params.payload.length),
    ]);
    const sealed = aes256GcmSeal(subkey, nonce, params.payload, aad);
    const wire = Buffer.concat([aad, sealed.combined]);
    return { subkey, nonce, wire };
  }

  const aad = Buffer.concat([
    Buffer.from([0x57, 1, 2, 1]),
    params.senderShortId,
    u32be(params.roomId),
    Buffer.from([params.keyEpoch & 0xff]),
    u32be(params.sessionId),
    Buffer.from([params.action & 0xff, params.priority & 0xff]),
    u16be(params.floorSeq),
    u32be(params.seq),
  ]);
  const sealed = aes256GcmSeal(subkey, nonce, Buffer.alloc(0), aad);
  const wire = Buffer.concat([aad, sealed.tag]);
  return { subkey, nonce, wire };
}

function buildPatternMessage(len, seedByte) {
  const buf = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = (seedByte + i * 31) & 0xff;
  }
  return buf;
}

const envRng = createMulberry32(0x5754_3562); // "WT5b"
const SPECIAL_SEQS = [0, 1, 0xffffffef, 0xfffffff0, 0xffffffff];
const SPECIAL_VOICE_LENS = [0, 1, 60, 1152, 1152, 1152];

const sealedCases = [];
const sealedMeta = [];

for (let i = 0; i < 300; i += 1) {
  const isVoice = i < 180;
  const rKey = randBytes(envRng, 32);
  const rId = i === 0 ? 0 : i === 1 ? 0xffffffff : randUint32(envRng);
  const epoch = i % 20 === 0 ? 0 : i % 20 === 1 ? 255 : randInt(envRng, 1, 254);
  const shortId = randBytes(envRng, 8);
  if (i % 3 === 0) {
    shortId[0] = (shortId[0] | 0x80) & 0xff; // force first byte >= 0x80
  }
  const sessId = i === 2 ? 0 : i === 3 ? 0xffffffff : randUint32(envRng);
  const seq =
    i < SPECIAL_SEQS.length * 4 ? SPECIAL_SEQS[i % SPECIAL_SEQS.length] : randUint32(envRng);

  if (isVoice) {
    const payloadLen =
      i < SPECIAL_VOICE_LENS.length
        ? SPECIAL_VOICE_LENS[i]
        : i % 15 === 0
          ? 0
          : i % 15 === 1
            ? 1
            : i % 15 === 2
              ? 60
              : randInt(envRng, 2, 256);
    const payload = randBytes(envRng, payloadLen);
    const timestamp = randUint32(envRng);
    const { subkey, nonce, wire } = sealEnvelopeNode({
      type: 'VOICE',
      roomKey: rKey,
      roomId: rId,
      keyEpoch: epoch,
      senderShortId: shortId,
      sessionId: sessId,
      seq,
      timestamp,
      payload,
    });
    const item = {
      id: i,
      type: 'VOICE',
      roomKeyHex: rKey.toString('hex'),
      roomId: rId,
      keyEpoch: epoch,
      senderShortIdHex: shortId.toString('hex'),
      sessionId: sessId,
      seq,
      timestamp,
      codec: 1,
      plaintextHex: payload.toString('hex'),
      subkeyHex: subkey.toString('hex'),
      nonceHex: nonce.toString('hex'),
      wireHex: wire.toString('hex'),
    };
    sealedCases.push(item);
    sealedMeta.push({ item, rKey, wire });
  } else {
    const action = randInt(envRng, 1, 3);
    const priority = randInt(envRng, 0, 3);
    const floorSeq = i === 180 ? 0 : i === 181 ? 65535 : randInt(envRng, 0, 65535);
    const { subkey, nonce, wire } = sealEnvelopeNode({
      type: 'FLOOR',
      roomKey: rKey,
      roomId: rId,
      keyEpoch: epoch,
      senderShortId: shortId,
      sessionId: sessId,
      action,
      priority,
      floorSeq,
      seq,
    });
    const item = {
      id: i,
      type: 'FLOOR',
      roomKeyHex: rKey.toString('hex'),
      roomId: rId,
      keyEpoch: epoch,
      senderShortIdHex: shortId.toString('hex'),
      sessionId: sessId,
      action,
      priority,
      floorSeq,
      seq,
      subkeyHex: subkey.toString('hex'),
      nonceHex: nonce.toString('hex'),
      wireHex: wire.toString('hex'),
    };
    sealedCases.push(item);
    sealedMeta.push({ item, rKey, wire });
  }
}

// 100 negative cases: 60 bit flips (header/ciphertext/tag) + 40 wrong key/metadata cases
const negativeCases = [];

// Pick compact base packets (length <= 140) so negative JSON stays compact
const compactVoiceBases = sealedMeta.filter(
  (m) => m.item.type === 'VOICE' && m.wire.length >= 60 && m.wire.length <= 160
);
const compactFloorBases = sealedMeta.filter((m) => m.item.type === 'FLOOR');

for (let i = 0; i < 60; i += 1) {
  const isVoice = i < 36;
  const base = isVoice
    ? compactVoiceBases[i % compactVoiceBases.length]
    : compactFloorBases[i % compactFloorBases.length];
  const mutated = Buffer.from(base.wire);
  let byteOffset;
  let region;
  if (isVoice) {
    const r = i % 3;
    if (r === 0) {
      // Valid structural header bytes that still reach AEAD: senderShortId(4..11), sessionId(17..20), seq(21..24), ts(25..28)
      const headerOffsets = [4, 5, 8, 11, 17, 19, 21, 24, 25, 28];
      byteOffset = headerOffsets[i % headerOffsets.length];
      region = 'header';
    } else if (r === 1) {
      // Ciphertext byte (32 .. wire.length - 17)
      byteOffset = randInt(envRng, 32, mutated.length - 17);
      region = 'ciphertext';
    } else {
      // Tag byte (last 16 bytes)
      byteOffset = randInt(envRng, mutated.length - 16, mutated.length - 1);
      region = 'tag';
    }
  } else {
    if (i % 2 === 0) {
      // Valid structural FLOOR header/body bytes: senderShortId(4..11), sessionId(17..20), floorSeq(23..24), seq(25..28)
      const floorHeaderOffsets = [4, 7, 11, 17, 20, 23, 24, 25, 28];
      byteOffset = floorHeaderOffsets[i % floorHeaderOffsets.length];
      region = 'header';
    } else {
      byteOffset = randInt(envRng, 29, 44);
      region = 'tag';
    }
  }
  const bit = randInt(envRng, 0, 7);
  mutated[byteOffset] ^= 1 << bit;

  negativeCases.push({
    id: i,
    kind: `bitflip_${base.item.type.toLowerCase()}_${region}`,
    roomKeyHex: base.item.roomKeyHex,
    roomId: base.item.roomId,
    keyEpoch: base.item.keyEpoch,
    wireHex: mutated.toString('hex'),
    expectReason: 'AUTH_FAILED',
  });
}

// 40 wrong-key / wrong-metadata cases (10 roomKey, 10 keyEpoch, 10 roomId, 5 senderShortId, 5 sessionId)
for (let i = 0; i < 40; i += 1) {
  const base =
    i % 2 === 0
      ? compactVoiceBases[(i + 7) % compactVoiceBases.length]
      : compactFloorBases[(i + 7) % compactFloorBases.length];
  let roomKeyHex = base.item.roomKeyHex;
  let roomId = base.item.roomId;
  let keyEpoch = base.item.keyEpoch;
  const wire = Buffer.from(base.wire);
  let kind;
  let expectReason;

  if (i < 10) {
    const wrongKey = Buffer.from(base.rKey);
    wrongKey[i % 32] ^= 0x01;
    roomKeyHex = wrongKey.toString('hex');
    kind = 'wrong_room_key';
    expectReason = 'AUTH_FAILED';
  } else if (i < 20) {
    keyEpoch = (base.item.keyEpoch + 1) & 0xff;
    kind = 'wrong_key_epoch';
    expectReason = 'UNKNOWN_KEY';
  } else if (i < 30) {
    roomId = (base.item.roomId ^ 1) >>> 0;
    kind = 'wrong_room_id';
    expectReason = 'UNKNOWN_KEY';
  } else if (i < 35) {
    wire[4 + (i % 8)] ^= 0x80;
    kind = 'wrong_sender_short_id';
    expectReason = 'AUTH_FAILED';
  } else {
    wire[17 + (i % 4)] ^= 0x01;
    kind = 'wrong_session_id';
    expectReason = 'AUTH_FAILED';
  }

  negativeCases.push({
    id: 60 + i,
    kind,
    roomKeyHex,
    roomId,
    keyEpoch,
    wireHex: wire.toString('hex'),
    expectReason,
  });
}

// 40 record-layer cases
const REQUIRED_RECORD_SIZES = [0, 1, 16383, 16384, 16385, 32768, 65536];
const recordCases = [];

for (let i = 0; i < 40; i += 1) {
  const sendKey = randBytes(envRng, 32);
  let msgLen;
  if (i < REQUIRED_RECORD_SIZES.length) {
    msgLen = REQUIRED_RECORD_SIZES[i];
  } else if (i < 32) {
    msgLen = randInt(envRng, 2, 2048);
  } else {
    msgLen = randInt(envRng, 2049, 65535);
  }

  const seedByte = randInt(envRng, 0, 255);
  const message =
    msgLen <= 2048 ? randBytes(envRng, msgLen) : buildPatternMessage(msgLen, seedByte);

  const fragCount = msgLen === 0 ? 1 : Math.ceil(msgLen / 16384);
  const frames = [];
  let offset = 0;
  for (let f = 0; f < fragCount; f += 1) {
    const isFinal = f === fragCount - 1;
    const end = isFinal ? msgLen : offset + 16384;
    const chunk = message.subarray(offset, end);
    const rec = buildRecordVector(sendKey, f, isFinal ? 0 : 1, chunk);
    frames.push(Buffer.from(rec.frameHex, 'hex'));
    offset = end;
  }

  if (msgLen <= 2048) {
    recordCases.push({
      id: i,
      sendKeyHex: sendKey.toString('hex'),
      initialCounter: 0,
      messageLen: msgLen,
      messageHex: message.toString('hex'),
      frameCount: frames.length,
      framesHex: frames.map((b) => b.toString('hex')),
    });
  } else {
    recordCases.push({
      id: i,
      sendKeyHex: sendKey.toString('hex'),
      initialCounter: 0,
      messageLen: msgLen,
      messageSeed: seedByte,
      messageSha256Hex: sha256(message).toString('hex'),
      frameCount: frames.length,
      framesSha256Hex: sha256(Buffer.concat(frames)).toString('hex'),
    });
  }
}

const envelopeRandomLines = [
  '{',
  `  "_comment": ${JSON.stringify('Independent randomized packet-AEAD and session-record test vectors generated by scripts/gen-crypto-vectors.mjs using ONLY Node.js built-in crypto (OpenSSL) and mulberry32 PRNG.')},`,
  '  "version": 1,',
  `  "sealedCount": ${sealedCases.length},`,
  `  "negativeCount": ${negativeCases.length},`,
  `  "recordCount": ${recordCases.length},`,
  '  "sealed": [',
  ...sealedCases.map(
    (c, idx) => `    ${JSON.stringify(c)}${idx < sealedCases.length - 1 ? ',' : ''}`
  ),
  '  ],',
  '  "negative": [',
  ...negativeCases.map(
    (c, idx) => `    ${JSON.stringify(c)}${idx < negativeCases.length - 1 ? ',' : ''}`
  ),
  '  ],',
  '  "records": [',
  ...recordCases.map(
    (c, idx) => `    ${JSON.stringify(c)}${idx < recordCases.length - 1 ? ',' : ''}`
  ),
  '  ]',
  '}',
  '',
];

const envelopeRandomOutPath = path.resolve(__dirname, '../spec/vectors/envelope_random.json');
fs.writeFileSync(envelopeRandomOutPath, envelopeRandomLines.join('\n'), 'utf8');
console.log(`Wrote ${envelopeRandomOutPath}`);
