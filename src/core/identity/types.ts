export const MemberRole = {
  MEMBER: 0,
  SUPERVISOR: 1,
  ADMIN: 2,
} as const;

export type MemberRoleValue = (typeof MemberRole)[keyof typeof MemberRole];

export interface DeviceIdentity {
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  agreementPrivateKey: Uint8Array;
  agreementPublicKey: Uint8Array;
  peerId: Uint8Array;
  senderShortId: Uint8Array;
}

export interface TeamRootIdentity {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  teamId: Uint8Array;
}

export interface MemberCert {
  version: number;
  teamId: Uint8Array;
  signingPub: Uint8Array;
  agreementPub: Uint8Array;
  role: MemberRoleValue;
  issuedAt: number;
  notAfter: number;
  name: string;
  peerId: Uint8Array;
  senderShortId: Uint8Array;
  signature: Uint8Array;
}

export type CertErrorReason =
  | 'BAD_LENGTH'
  | 'BAD_VERSION'
  | 'TEAM_ID_MISMATCH'
  | 'BAD_ROLE'
  | 'BAD_NAME'
  | 'EXPIRED'
  | 'BAD_SIGNATURE';

export type DecodeCertResult =
  | { ok: true; cert: MemberCert }
  | { ok: false; reason: 'BAD_LENGTH' | 'BAD_VERSION' | 'BAD_ROLE' | 'BAD_NAME' };

export type VerifyCertResult =
  { ok: true; cert: MemberCert } | { ok: false; reason: CertErrorReason };

export interface RevocationRecord {
  version: number;
  teamId: Uint8Array;
  revokedPeerId: Uint8Array;
  revSeq: number;
  issuedAt: number;
  signature: Uint8Array;
}

export type RevocationErrorReason =
  'BAD_LENGTH' | 'BAD_VERSION' | 'TEAM_ID_MISMATCH' | 'BAD_SIGNATURE';

export type DecodeRevocationResult =
  { ok: true; record: RevocationRecord } | { ok: false; reason: 'BAD_LENGTH' | 'BAD_VERSION' };

export type VerifyRevocationResult =
  { ok: true; record: RevocationRecord } | { ok: false; reason: RevocationErrorReason };

export interface OpenedKeyGrant {
  version: number;
  teamId: Uint8Array;
  roomId: number;
  keyEpoch: number;
  recipientPeerId: Uint8Array;
  ephPub: Uint8Array;
  roomKey: Uint8Array;
}

export type KeyGrantErrorReason =
  | 'BAD_LENGTH'
  | 'BAD_VERSION'
  | 'TEAM_ID_MISMATCH'
  | 'BAD_SIGNATURE'
  | 'WRONG_RECIPIENT'
  | 'DECRYPT_FAILED';

export type OpenKeyGrantResult =
  { ok: true; grant: OpenedKeyGrant } | { ok: false; reason: KeyGrantErrorReason };
