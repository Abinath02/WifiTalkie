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

export interface SecretStore {
  get(key: string): Promise<Uint8Array | null>;
  set(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Clock {
  nowSec(): number;
}

export interface JoinRequest {
  version: number;
  signingPub: Uint8Array;
  agreementPub: Uint8Array;
  name: string;
  peerId: Uint8Array;
  senderShortId: Uint8Array;
  signature: Uint8Array;
}

export type JoinRequestErrorReason = 'BAD_LENGTH' | 'BAD_VERSION' | 'BAD_NAME' | 'BAD_SIGNATURE';

export type DecodeJoinRequestResult =
  { ok: true; request: JoinRequest } | { ok: false; reason: JoinRequestErrorReason };

export interface InspectedJoinRequest {
  version: number;
  signingPub: Uint8Array;
  agreementPub: Uint8Array;
  name: string;
  peerId: Uint8Array;
  senderShortId: Uint8Array;
  signature: Uint8Array;
  proofOfPossessionValid: boolean;
}

export type InspectJoinRequestResult =
  | { ok: true; request: InspectedJoinRequest }
  | { ok: false; reason: 'BAD_LENGTH' | 'BAD_VERSION' | 'BAD_NAME' };

export interface TeamInvite {
  version: number;
  rootPub: Uint8Array;
  teamId: Uint8Array;
  fingerprint: string;
  teamName: string;
}

export type TeamInviteErrorReason = 'BAD_LENGTH' | 'BAD_VERSION' | 'BAD_NAME';

export type DecodeInviteResult =
  { ok: true; invite: TeamInvite } | { ok: false; reason: TeamInviteErrorReason };

export interface WelcomeBundle {
  certBytes: Uint8Array;
  grants: Uint8Array[];
}

export type WelcomeBundleErrorReason = 'BAD_LENGTH' | 'BAD_MAGIC' | 'TRAILING_BYTES';

export type DecodeWelcomeResult =
  { ok: true; bundle: WelcomeBundle } | { ok: false; reason: WelcomeBundleErrorReason };

export type TextDecodeErrorReason = 'BAD_PREFIX' | 'BAD_BASE64';

export type DecodeJoinRequestTextResult =
  | { ok: true; request: JoinRequest }
  | { ok: false; reason: TextDecodeErrorReason | JoinRequestErrorReason };

export type InspectJoinRequestTextResult =
  | { ok: true; request: InspectedJoinRequest }
  | { ok: false; reason: TextDecodeErrorReason | 'BAD_LENGTH' | 'BAD_VERSION' | 'BAD_NAME' };

export type DecodeInviteTextResult =
  | { ok: true; invite: TeamInvite }
  | { ok: false; reason: TextDecodeErrorReason | TeamInviteErrorReason };

export type DecodeWelcomeTextResult =
  | { ok: true; bundle: WelcomeBundle }
  | { ok: false; reason: TextDecodeErrorReason | WelcomeBundleErrorReason };

export type IdentityStatus = 'none' | 'admin' | 'member';

export interface PublicRoomState {
  roomId: number;
  epoch: number;
}

/**
 * Everything a phone needs to become one member (ADR-062). SECRET: it holds the member's private
 * keys. It exists only while an account is made or opened, and inside an encrypted login card.
 */
export interface AccountKeys {
  signSeed: Uint8Array;
  agreeSeed: Uint8Array;
  inviteBytes: Uint8Array;
  welcomeBytes: Uint8Array;
}

export interface PublicIdentityState {
  status: IdentityStatus;
  teamId: string | null;
  teamName: string | null;
  fingerprint: string | null;
  name: string | null;
  role: MemberRoleValue | null;
  rooms: PublicRoomState[];
  devicePeerId: string | null;
  deviceShortId: string | null;
}

/**
 * Services-layer-only handshake credentials (contains device Ed25519 signingPrivateKey).
 * NEVER store in Zustand, emit in events, or log.
 */
export interface HandshakeCredentials {
  signingPrivateKey: Uint8Array;
  ownCertBytes: Uint8Array;
  rootPub: Uint8Array;
  peerId: Uint8Array;
  shortId: Uint8Array;
  teamId: Uint8Array;
  role: MemberRoleValue;
}

export type IdentityErrorCode =
  | 'STORAGE_CORRUPTED'
  | 'INVALID_NAME'
  | 'NOT_ADMIN'
  | 'NO_PINNED_TEAM'
  | 'NO_PENDING_INVITE'
  | 'INVALID_INVITE'
  | 'INVALID_JOIN_REQUEST'
  | 'INVALID_WELCOME'
  | 'CERT_VERIFICATION_FAILED'
  | 'KEY_MISMATCH'
  | 'KEYGRANT_FAILED'
  | 'ROOM_NOT_FOUND'
  | 'BACKUP_FAILED'
  | 'BACKUP_ROOT_MISMATCH'
  | 'INVALID_RECIPIENT'
  | 'INVALID_ROLE'
  | 'INVALID_PEER'
  | 'CANNOT_REVOKE_SELF'
  | 'TOO_MANY_ROOMS'
  | 'ALREADY_IN_TEAM';

export interface IdentityError {
  code: IdentityErrorCode;
  message: string;
  detail?: string;
}

export type IdentityResult<T> = { ok: true; value: T } | { ok: false; error: IdentityError };
