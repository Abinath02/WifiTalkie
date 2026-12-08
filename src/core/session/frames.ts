import { ED25519_SIG_SIZE, SHA256_SIZE, X25519_KEY_SIZE } from '../crypto';
import { CERT_MAX_NAME_BYTES, CERT_MIN_STRUCTURAL_SIZE } from '../identity';
import {
  HANDSHAKE_PROTOCOL_VERSION,
  HS1_BODY_SIZE,
  HS2_FIXED_OVERHEAD,
  HS2_FIXED_PREFIX_SIZE,
  HS3_FIXED_OVERHEAD,
  HS3_FIXED_PREFIX_SIZE,
  HS_NONCE_SIZE,
  RECORD_BODY_MAX,
  RECORD_BODY_MIN,
  SESSION_FRAME_HEADER_SIZE,
  SESSION_FRAME_VERSION,
  SessionFrameType,
  type DecodeSessionBodyResult,
  type DecodeSessionFrameResult,
  type Hs1Body,
  type Hs2Body,
  type Hs3Body,
  type RecordBody,
  type SessionFrameTypeValue,
} from './types';

export const CERT_MIN_WIRE_SIZE = CERT_MIN_STRUCTURAL_SIZE + 1; // 172 (nameLen >= 1)
export const CERT_MAX_WIRE_SIZE = CERT_MIN_STRUCTURAL_SIZE + CERT_MAX_NAME_BYTES; // 203

export function buildSessionHeader(type: SessionFrameTypeValue, bodyLen: number): Uint8Array {
  const header = new Uint8Array(SESSION_FRAME_HEADER_SIZE);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  view.setUint8(0, type);
  view.setUint8(1, SESSION_FRAME_VERSION);
  view.setUint32(2, bodyLen >>> 0, false);
  return header;
}

export function wrapSessionFrame(type: SessionFrameTypeValue, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(SESSION_FRAME_HEADER_SIZE + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, type);
  view.setUint8(1, SESSION_FRAME_VERSION);
  view.setUint32(2, body.byteLength >>> 0, false);
  out.set(body, SESSION_FRAME_HEADER_SIZE);
  return out;
}

export function encodeHs1Body(
  teamId: Uint8Array,
  ephPubI: Uint8Array,
  nonceI: Uint8Array
): Uint8Array {
  if (teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  if (ephPubI.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`ephPubI must be ${X25519_KEY_SIZE} bytes`);
  }
  if (nonceI.byteLength !== HS_NONCE_SIZE) {
    throw new RangeError(`nonceI must be ${HS_NONCE_SIZE} bytes`);
  }
  const body = new Uint8Array(HS1_BODY_SIZE);
  body[0] = HANDSHAKE_PROTOCOL_VERSION;
  body.set(teamId, 1);
  body.set(ephPubI, 33);
  body.set(nonceI, 65);
  return body;
}

export function encodeHs1Frame(
  teamId: Uint8Array,
  ephPubI: Uint8Array,
  nonceI: Uint8Array
): Uint8Array {
  return wrapSessionFrame(SessionFrameType.HS1, encodeHs1Body(teamId, ephPubI, nonceI));
}

export function encodeHs2UnsignedPrefix(
  ephPubR: Uint8Array,
  nonceR: Uint8Array,
  certR: Uint8Array
): Uint8Array {
  if (ephPubR.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`ephPubR must be ${X25519_KEY_SIZE} bytes`);
  }
  if (nonceR.byteLength !== HS_NONCE_SIZE) {
    throw new RangeError(`nonceR must be ${HS_NONCE_SIZE} bytes`);
  }
  if (certR.byteLength < CERT_MIN_WIRE_SIZE || certR.byteLength > CERT_MAX_WIRE_SIZE) {
    throw new RangeError(`certR length must be ${CERT_MIN_WIRE_SIZE}..${CERT_MAX_WIRE_SIZE}`);
  }
  const prefix = new Uint8Array(HS2_FIXED_PREFIX_SIZE + certR.byteLength);
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  prefix.set(ephPubR, 0);
  prefix.set(nonceR, 32);
  view.setUint16(64, certR.byteLength, false);
  prefix.set(certR, 66);
  return prefix;
}

export function encodeHs2BodyFromPrefix(prefix: Uint8Array, sigR: Uint8Array): Uint8Array {
  if (sigR.byteLength !== ED25519_SIG_SIZE) {
    throw new RangeError(`sigR must be ${ED25519_SIG_SIZE} bytes`);
  }
  const body = new Uint8Array(prefix.byteLength + ED25519_SIG_SIZE);
  body.set(prefix, 0);
  body.set(sigR, prefix.byteLength);
  return body;
}

export function encodeHs2Frame(
  ephPubR: Uint8Array,
  nonceR: Uint8Array,
  certR: Uint8Array,
  sigR: Uint8Array
): Uint8Array {
  const prefix = encodeHs2UnsignedPrefix(ephPubR, nonceR, certR);
  return wrapSessionFrame(SessionFrameType.HS2, encodeHs2BodyFromPrefix(prefix, sigR));
}

export function encodeHs3UnsignedPrefix(certI: Uint8Array): Uint8Array {
  if (certI.byteLength < CERT_MIN_WIRE_SIZE || certI.byteLength > CERT_MAX_WIRE_SIZE) {
    throw new RangeError(`certI length must be ${CERT_MIN_WIRE_SIZE}..${CERT_MAX_WIRE_SIZE}`);
  }
  const prefix = new Uint8Array(HS3_FIXED_PREFIX_SIZE + certI.byteLength);
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  view.setUint16(0, certI.byteLength, false);
  prefix.set(certI, 2);
  return prefix;
}

export function encodeHs3BodyFromPrefix(prefix: Uint8Array, sigI: Uint8Array): Uint8Array {
  if (sigI.byteLength !== ED25519_SIG_SIZE) {
    throw new RangeError(`sigI must be ${ED25519_SIG_SIZE} bytes`);
  }
  const body = new Uint8Array(prefix.byteLength + ED25519_SIG_SIZE);
  body.set(prefix, 0);
  body.set(sigI, prefix.byteLength);
  return body;
}

export function encodeHs3Frame(certI: Uint8Array, sigI: Uint8Array): Uint8Array {
  const prefix = encodeHs3UnsignedPrefix(certI);
  return wrapSessionFrame(SessionFrameType.HS3, encodeHs3BodyFromPrefix(prefix, sigI));
}

export function encodeRecordFrame(ciphertextWithTag: Uint8Array): Uint8Array {
  if (
    ciphertextWithTag.byteLength < RECORD_BODY_MIN ||
    ciphertextWithTag.byteLength > RECORD_BODY_MAX
  ) {
    throw new RangeError(
      `RECORD body length ${ciphertextWithTag.byteLength} outside ${RECORD_BODY_MIN}..${RECORD_BODY_MAX}`
    );
  }
  return wrapSessionFrame(SessionFrameType.RECORD, ciphertextWithTag);
}

/**
 * Decodes an HS1 body (exact 97 bytes). Never throws.
 */
export function decodeHs1Body(body: Uint8Array): DecodeSessionBodyResult<Hs1Body> {
  if (body.byteLength < HS1_BODY_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > HS1_BODY_SIZE) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }
  const version = body[0];
  if (version !== HANDSHAKE_PROTOCOL_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }
  return {
    ok: true,
    body: {
      version,
      teamId: body.slice(1, 33),
      ephPubI: body.slice(33, 65),
      nonceI: body.slice(65, 97),
      rawBody: body.slice(),
    },
  };
}

/**
 * Decodes an HS2 body (130 + certLenR bytes, 172 <= certLenR <= 203). Never throws.
 */
export function decodeHs2Body(body: Uint8Array): DecodeSessionBodyResult<Hs2Body> {
  if (body.byteLength < HS2_FIXED_OVERHEAD + CERT_MIN_WIRE_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > HS2_FIXED_OVERHEAD + CERT_MAX_WIRE_SIZE) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const certLenR = view.getUint16(64, false);
  if (certLenR < CERT_MIN_WIRE_SIZE || certLenR > CERT_MAX_WIRE_SIZE) {
    return { ok: false, reason: 'BAD_CERT_LEN' };
  }
  const expected = HS2_FIXED_OVERHEAD + certLenR;
  if (body.byteLength < expected) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > expected) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }
  const prefixEnd = HS2_FIXED_PREFIX_SIZE + certLenR;
  return {
    ok: true,
    body: {
      ephPubR: body.slice(0, 32),
      nonceR: body.slice(32, 64),
      certR: body.slice(66, prefixEnd),
      sigR: body.slice(prefixEnd, prefixEnd + ED25519_SIG_SIZE),
      unsignedPrefix: body.slice(0, prefixEnd),
      rawBody: body.slice(),
    },
  };
}

/**
 * Decodes an HS3 body (66 + certLenI bytes, 172 <= certLenI <= 203). Never throws.
 */
export function decodeHs3Body(body: Uint8Array): DecodeSessionBodyResult<Hs3Body> {
  if (body.byteLength < HS3_FIXED_OVERHEAD + CERT_MIN_WIRE_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > HS3_FIXED_OVERHEAD + CERT_MAX_WIRE_SIZE) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const certLenI = view.getUint16(0, false);
  if (certLenI < CERT_MIN_WIRE_SIZE || certLenI > CERT_MAX_WIRE_SIZE) {
    return { ok: false, reason: 'BAD_CERT_LEN' };
  }
  const expected = HS3_FIXED_OVERHEAD + certLenI;
  if (body.byteLength < expected) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > expected) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }
  const prefixEnd = HS3_FIXED_PREFIX_SIZE + certLenI;
  return {
    ok: true,
    body: {
      certI: body.slice(2, prefixEnd),
      sigI: body.slice(prefixEnd, prefixEnd + ED25519_SIG_SIZE),
      unsignedPrefix: body.slice(0, prefixEnd),
      rawBody: body.slice(),
    },
  };
}

/**
 * Decodes a RECORD body (17..16,401 bytes) with its 6-byte AAD header. Never throws.
 */
export function decodeRecordBody(
  body: Uint8Array,
  header: Uint8Array
): DecodeSessionBodyResult<RecordBody> {
  if (header.byteLength !== SESSION_FRAME_HEADER_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength < RECORD_BODY_MIN) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (body.byteLength > RECORD_BODY_MAX) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  return {
    ok: true,
    body: {
      header: header.slice(),
      ciphertextWithTag: body.slice(),
    },
  };
}

/**
 * Decodes a full session wire frame (HS1=16, HS2=17, HS3=18, RECORD=19).
 * Never throws on untrusted input.
 */
export function decodeSessionFrame(bytes: Uint8Array): DecodeSessionFrameResult {
  if (bytes.byteLength < SESSION_FRAME_HEADER_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  const version = view.getUint8(1);
  const bodyLen = view.getUint32(2, false);

  if (version !== SESSION_FRAME_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }
  if (
    type !== SessionFrameType.HS1 &&
    type !== SessionFrameType.HS2 &&
    type !== SessionFrameType.HS3 &&
    type !== SessionFrameType.RECORD
  ) {
    return { ok: false, reason: 'BAD_TYPE' };
  }
  if (bodyLen > RECORD_BODY_MAX) {
    return { ok: false, reason: 'FRAME_TOO_LARGE' };
  }
  const expectedTotal = SESSION_FRAME_HEADER_SIZE + bodyLen;
  if (bytes.byteLength < expectedTotal) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (bytes.byteLength > expectedTotal) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const header = bytes.subarray(0, SESSION_FRAME_HEADER_SIZE);
  const bodySlice = bytes.subarray(SESSION_FRAME_HEADER_SIZE);

  switch (type) {
    case SessionFrameType.HS1: {
      const res = decodeHs1Body(bodySlice);
      if (!res.ok) {
        return res;
      }
      return { ok: true, frame: { type: SessionFrameType.HS1, version, body: res.body } };
    }
    case SessionFrameType.HS2: {
      const res = decodeHs2Body(bodySlice);
      if (!res.ok) {
        return res;
      }
      return { ok: true, frame: { type: SessionFrameType.HS2, version, body: res.body } };
    }
    case SessionFrameType.HS3: {
      const res = decodeHs3Body(bodySlice);
      if (!res.ok) {
        return res;
      }
      return { ok: true, frame: { type: SessionFrameType.HS3, version, body: res.body } };
    }
    case SessionFrameType.RECORD: {
      const res = decodeRecordBody(bodySlice, header);
      if (!res.ok) {
        return res;
      }
      return { ok: true, frame: { type: SessionFrameType.RECORD, version, body: res.body } };
    }
  }
}
