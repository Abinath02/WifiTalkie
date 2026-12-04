import {
  ED25519_KEY_SIZE,
  SHA256_SIZE,
  X25519_KEY_SIZE,
  ed25519GetPublicKey,
  hashSha256,
  x25519GetPublicKey,
  type RandomSource,
} from '../crypto';
import { SENDER_SHORT_ID_BYTES } from '../protocol';
import type { DeviceIdentity, TeamRootIdentity } from './types';

export function derivePeerId(signingPublicKey: Uint8Array): Uint8Array {
  if (signingPublicKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`signingPublicKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  return hashSha256(signingPublicKey);
}

export function deriveShortId(peerId: Uint8Array): Uint8Array {
  if (peerId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`peerId must be ${SHA256_SIZE} bytes`);
  }
  return peerId.slice(0, SENDER_SHORT_ID_BYTES);
}

export function deriveTeamId(rootPublicKey: Uint8Array): Uint8Array {
  if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`rootPublicKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  return hashSha256(rootPublicKey);
}

export function deviceIdentityFromSeeds(
  signingPrivateKey: Uint8Array,
  agreementPrivateKey: Uint8Array
): DeviceIdentity {
  if (signingPrivateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`signingPrivateKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  if (agreementPrivateKey.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`agreementPrivateKey must be ${X25519_KEY_SIZE} bytes`);
  }

  const signPriv = signingPrivateKey.slice();
  const agreePriv = agreementPrivateKey.slice();
  const signingPublicKey = ed25519GetPublicKey(signPriv);
  const agreementPublicKey = x25519GetPublicKey(agreePriv);
  const peerId = derivePeerId(signingPublicKey);
  const senderShortId = deriveShortId(peerId);

  return {
    signingPrivateKey: signPriv,
    signingPublicKey,
    agreementPrivateKey: agreePriv,
    agreementPublicKey,
    peerId,
    senderShortId,
  };
}

export function generateDeviceIdentity(rng: RandomSource): DeviceIdentity {
  const signingSeed = rng.bytes(ED25519_KEY_SIZE);
  const agreementSeed = rng.bytes(X25519_KEY_SIZE);
  return deviceIdentityFromSeeds(signingSeed, agreementSeed);
}

export function teamRootFromSeed(privateKey: Uint8Array): TeamRootIdentity {
  if (privateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`Team root privateKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  const priv = privateKey.slice();
  const publicKey = ed25519GetPublicKey(priv);
  const teamId = deriveTeamId(publicKey);
  return {
    privateKey: priv,
    publicKey,
    teamId,
  };
}

export function generateTeamRoot(rng: RandomSource): TeamRootIdentity {
  const seed = rng.bytes(ED25519_KEY_SIZE);
  return teamRootFromSeed(seed);
}
