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
