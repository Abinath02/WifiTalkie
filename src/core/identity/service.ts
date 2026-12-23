import {
  ED25519_KEY_SIZE,
  ROOM_KEY_SIZE,
  RoomKeyring,
  X25519_KEY_SIZE,
  constantTimeEqual,
  exportBackup,
  exportBackupWithRecoveryCode,
  generateRoomKey,
  importBackup,
  type BackupScryptParams,
  type BackupSecret,
  type RandomSource,
} from '../crypto';
import { createLogger, type Logger } from '../logger';
import { bytesToHex } from '../protocol';
import { issueCert, verifyCert } from './cert';
import { createKeyGrant, openKeyGrant } from './keygrant';
import { issueRevocation } from './revocation';
import {
  deviceIdentityFromSeeds,
  generateDeviceIdentity,
  generateTeamRoot,
  teamRootFromSeed,
} from './keys';
import {
  decodeInvite,
  decodeInviteText,
  decodeJoinRequestText,
  decodeWelcome,
  decodeWelcomeText,
  encodeInvite,
  encodeInviteText,
  encodeJoinRequest,
  encodeJoinRequestText,
  encodeValidatedName,
  encodeWelcome,
  encodeWelcomeText,
  formatTeamFingerprint,
} from './onboarding';
import {
  MemberRole,
  type AccountKeys,
  type Clock,
  type DeviceIdentity,
  type HandshakeCredentials,
  type IdentityError,
  type IdentityErrorCode,
  type IdentityResult,
  type MemberRoleValue,
  type PublicIdentityState,
  type PublicRoomState,
  type SecretStore,
  type TeamInvite,
} from './types';

export const IDENTITY_STORAGE_VERSION = 1;
export const DEFAULT_ROOM_ID = 1;
export const DEFAULT_ROOM_EPOCH = 1;
/** Most channels (rooms) one team can have (ADR-038). */
export const MAX_ROOMS = 8;

export const IDENTITY_STORAGE_KEYS = {
  DEVICE_SIGN_SEED: 'device.sign_seed',
  DEVICE_AGREE_SEED: 'device.agree_seed',
  TEAM_ROOT_SEED: 'team.root_seed',
  TEAM_PINNED: 'team.pinned',
  TEAM_CERT: 'team.cert',
  TEAM_KEYRING: 'team.keyring',
} as const;

export interface IdentityServiceDeps {
  store: SecretStore;
  rng: RandomSource;
  clock: Clock;
  logger?: Logger;
}

export interface ParsedInvitePreview {
  teamName: string;
  teamId: string;
  fingerprint: string;
}

export interface CreatedTeamResult {
  invite: TeamInvite;
  inviteBytes: Uint8Array;
  inviteText: string;
}

export interface CreatedJoinRequestResult {
  requestBytes: Uint8Array;
  requestText: string;
}

export interface IssuedWelcomeResult {
  welcomeBytes: Uint8Array;
  welcomeText: string;
  certBytes: Uint8Array;
  grants: Uint8Array[];
  memberName: string;
  role: MemberRoleValue;
}

/** SECRET through `keys`: goes into an encrypted login card and nowhere else (ADR-062). */
export interface CreatedAccountResult {
  keys: AccountKeys;
  certBytes: Uint8Array;
  peerIdHex: string;
}

export interface RotatedRoomKeyResult {
  roomId: number;
  keyEpoch: number;
  grants: Uint8Array[];
}

/** How exportRootBackup protects the file: scrypt passphrase (kdfId 1) or recovery code (kdfId 2). */
export type RootBackupExportMode =
  | { kind: 'passphrase'; passphrase: string; params?: Partial<BackupScryptParams> }
  | { kind: 'recoveryCode' };

export interface ExportedRootBackup {
  /** WTB1 file bytes. */
  file: Uint8Array;
  /** Formatted 28-char recovery code (7 groups of 4). Present only for mode 'recoveryCode'. */
  recoveryCode?: string;
}

export interface ImportedRootBackupResult {
  teamId: string;
  fingerprint: string;
  rootPub: Uint8Array;
}

type SafeReadResult =
  | { status: 'absent' }
  | { status: 'corrupted'; key: string }
  | { status: 'present'; bytes: Uint8Array };

function err<T>(code: IdentityErrorCode, message: string, detail?: string): IdentityResult<T> {
  const error: IdentityError = detail !== undefined ? { code, message, detail } : { code, message };
  return { ok: false, error };
}

function clampU32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return floored > 0xffffffff ? 0xffffffff : floored;
}

function isValidRole(role: number): role is MemberRoleValue {
  return role === MemberRole.MEMBER || role === MemberRole.SUPERVISOR || role === MemberRole.ADMIN;
}

function encodeVersionedSeed(seed: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + seed.byteLength);
  out[0] = IDENTITY_STORAGE_VERSION;
  out.set(seed, 1);
  return out;
}

function decodeVersionedSeed(bytes: Uint8Array, expectedSize: number): Uint8Array | null {
  if (bytes.byteLength !== 1 + expectedSize || bytes[0] !== IDENTITY_STORAGE_VERSION) {
    return null;
  }
  return bytes.slice(1);
}

function encodeVersionedBlob(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = IDENTITY_STORAGE_VERSION;
  out.set(payload, 1);
  return out;
}

function decodeVersionedBlob(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 2 || bytes[0] !== IDENTITY_STORAGE_VERSION) {
    return null;
  }
  return bytes.slice(1);
}

/**
 * Binary persisted keyring format (v1):
 * version(1) | roomCount(u16 BE) | repeated { roomId(u32 BE) | epochCount(u8: 1..2) | repeated { keyEpoch(u8) | roomKey(32) } }
 * Epochs are stored newest-first ([current] or [current, previous]).
 */
function encodeKeyring(keyring: RoomKeyring): Uint8Array {
  const roomIds = keyring.listRoomIds();
  if (roomIds.length > 0xffff) {
    throw new RangeError('Too many rooms in keyring');
  }

  let totalBytes = 3; // version(1) + roomCount(2)
  const serializedRooms: { roomId: number; entries: { epoch: number; key: Uint8Array }[] }[] = [];

  for (const roomId of roomIds) {
    const epochs = keyring.listEpochs(roomId);
    const entries: { epoch: number; key: Uint8Array }[] = [];
    for (const epoch of epochs) {
      const key = keyring.getKey(roomId, epoch);
      if (key !== null) {
        entries.push({ epoch, key });
      }
    }
    if (entries.length === 0 || entries.length > 2) {
      throw new RangeError('Invalid room epoch count during keyring encode');
    }
    serializedRooms.push({ roomId, entries });
    totalBytes += 4 + 1 + entries.length * (1 + ROOM_KEY_SIZE);
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = IDENTITY_STORAGE_VERSION;
  view.setUint16(1, serializedRooms.length, false);

  let cursor = 3;
  for (const room of serializedRooms) {
    view.setUint32(cursor, room.roomId, false);
    cursor += 4;
    out[cursor] = room.entries.length;
    cursor += 1;
    for (const entry of room.entries) {
      out[cursor] = entry.epoch;
      cursor += 1;
      out.set(entry.key, cursor);
      cursor += ROOM_KEY_SIZE;
    }
  }

  return out;
}

function decodeKeyring(bytes: Uint8Array): RoomKeyring | null {
  if (bytes.byteLength < 3 || bytes[0] !== IDENTITY_STORAGE_VERSION) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const roomCount = view.getUint16(1, false);
  const keyring = new RoomKeyring();
  const seenRooms = new Set<number>();

  let cursor = 3;
  for (let r = 0; r < roomCount; r += 1) {
    if (cursor + 5 > bytes.byteLength) {
      return null;
    }
    const roomId = view.getUint32(cursor, false);
    cursor += 4;
    if (seenRooms.has(roomId)) {
      return null;
    }
    seenRooms.add(roomId);

    const epochCount = bytes[cursor];
    cursor += 1;
    if (epochCount < 1 || epochCount > 2) {
      return null;
    }

    const needed = epochCount * (1 + ROOM_KEY_SIZE);
    if (cursor + needed > bytes.byteLength) {
      return null;
    }

    const entries: { epoch: number; key: Uint8Array }[] = [];
    for (let e = 0; e < epochCount; e += 1) {
      const epoch = bytes[cursor];
      cursor += 1;
      const key = bytes.slice(cursor, cursor + ROOM_KEY_SIZE);
      cursor += ROOM_KEY_SIZE;
      entries.push({ epoch, key });
    }

    // Stored newest-first ([current, previous]); insert oldest first so setKey preserves current & previous.
    if (entries.length === 2) {
      if (entries[0].epoch === entries[1].epoch) {
        return null;
      }
      keyring.setKey(roomId, entries[1].epoch, entries[1].key);
      keyring.setKey(roomId, entries[0].epoch, entries[0].key);
    } else {
      keyring.setKey(roomId, entries[0].epoch, entries[0].key);
    }
  }

  if (cursor !== bytes.byteLength) {
    return null;
  }

  return keyring;
}

/**
 * Pure platform-neutral identity orchestration service.
 * Dependencies (SecretStore, RandomSource, Clock) are injected; secrets are never logged or leaked.
 */
export class IdentityService {
  private readonly store: SecretStore;
  private readonly rng: RandomSource;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private pendingInvite: TeamInvite | null = null;

  public constructor(deps: IdentityServiceDeps) {
    this.store = deps.store;
    this.rng = deps.rng;
    this.clock = deps.clock;
    this.logger = deps.logger ?? createLogger('identity');
  }

  private async safeRead(key: string): Promise<SafeReadResult> {
    try {
      const raw = await this.store.get(key);
      if (raw === null) {
        return { status: 'absent' };
      }
      return { status: 'present', bytes: raw };
    } catch {
      this.logger.warn('SecretStore read failed; treating entry as corrupted', { key });
      return { status: 'corrupted', key };
    }
  }

  private async readDeviceIdentityIfPresent(): Promise<IdentityResult<DeviceIdentity | null>> {
    const signRes = await this.safeRead(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED);
    const agreeRes = await this.safeRead(IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED);

    if (signRes.status === 'corrupted' || agreeRes.status === 'corrupted') {
      return err('STORAGE_CORRUPTED', 'Device identity storage entry is corrupted');
    }

    if (signRes.status === 'absent' && agreeRes.status === 'absent') {
      return { ok: true, value: null };
    }

    if (signRes.status !== 'present' || agreeRes.status !== 'present') {
      return err('STORAGE_CORRUPTED', 'Device identity storage is incomplete');
    }

    const signSeed = decodeVersionedSeed(signRes.bytes, ED25519_KEY_SIZE);
    const agreeSeed = decodeVersionedSeed(agreeRes.bytes, X25519_KEY_SIZE);
    if (signSeed === null || agreeSeed === null) {
      return err('STORAGE_CORRUPTED', 'Device identity seed format is invalid');
    }

    return { ok: true, value: deviceIdentityFromSeeds(signSeed, agreeSeed) };
  }

  private async readPinnedInvite(): Promise<IdentityResult<TeamInvite | null>> {
    const res = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_PINNED);
    if (res.status === 'corrupted') {
      return err('STORAGE_CORRUPTED', 'Pinned team storage entry is corrupted');
    }
    if (res.status === 'absent') {
      return { ok: true, value: null };
    }
    const decoded = decodeInvite(res.bytes);
    if (!decoded.ok) {
      return err('STORAGE_CORRUPTED', 'Pinned team storage format is invalid', decoded.reason);
    }
    return { ok: true, value: decoded.invite };
  }

  private async readRootSeed(): Promise<IdentityResult<Uint8Array | null>> {
    const res = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED);
    if (res.status === 'corrupted') {
      return err('STORAGE_CORRUPTED', 'Team root seed storage entry is corrupted');
    }
    if (res.status === 'absent') {
      return { ok: true, value: null };
    }
    const seed = decodeVersionedSeed(res.bytes, ED25519_KEY_SIZE);
    if (seed === null) {
      return err('STORAGE_CORRUPTED', 'Team root seed format is invalid');
    }
    return { ok: true, value: seed };
  }

  private async readOwnCertBytes(): Promise<IdentityResult<Uint8Array | null>> {
    const res = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_CERT);
    if (res.status === 'corrupted') {
      return err('STORAGE_CORRUPTED', 'Member certificate storage entry is corrupted');
    }
    if (res.status === 'absent') {
      return { ok: true, value: null };
    }
    const certBytes = decodeVersionedBlob(res.bytes);
    if (certBytes === null) {
      return err('STORAGE_CORRUPTED', 'Member certificate storage format is invalid');
    }
    return { ok: true, value: certBytes };
  }

  private async readKeyring(): Promise<IdentityResult<RoomKeyring | null>> {
    const res = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);
    if (res.status === 'corrupted') {
      return err('STORAGE_CORRUPTED', 'Keyring storage entry is corrupted');
    }
    if (res.status === 'absent') {
      return { ok: true, value: null };
    }
    const keyring = decodeKeyring(res.bytes);
    if (keyring === null) {
      return err('STORAGE_CORRUPTED', 'Keyring storage format is invalid');
    }
    return { ok: true, value: keyring };
  }

  /**
   * Loads existing device identity or generates and stores two separate 32-byte seeds.
   */
  public async ensureDeviceIdentity(): Promise<IdentityResult<DeviceIdentity>> {
    const existing = await this.readDeviceIdentityIfPresent();
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      return { ok: true, value: existing.value };
    }

    const identity = generateDeviceIdentity(this.rng);
    await this.store.set(
      IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED,
      encodeVersionedSeed(identity.signingPrivateKey)
    );
    await this.store.set(
      IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED,
      encodeVersionedSeed(identity.agreementPrivateKey)
    );

    this.logger.info('Generated new device identity', {
      shortId: bytesToHex(identity.senderShortId),
    });
    return { ok: true, value: identity };
  }

  /**
   * Creates a new team on this device (admin), pins rootPub, issues admin cert (notAfter = 0),
   * initializes default roomId = 1 epoch = 1 with a random RoomKey, and returns the TeamInvite.
   */
  public async createTeam(
    teamName: string,
    adminName: string
  ): Promise<IdentityResult<CreatedTeamResult>> {
    if (encodeValidatedName(teamName) === null) {
      return err('INVALID_NAME', 'Team name must be 1..32 valid UTF-8 bytes without control chars');
    }
    if (encodeValidatedName(adminName) === null) {
      return err(
        'INVALID_NAME',
        'Admin name must be 1..32 valid UTF-8 bytes without control chars'
      );
    }

    const deviceRes = await this.ensureDeviceIdentity();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const device = deviceRes.value;

    const root = generateTeamRoot(this.rng);
    const inviteBytes = encodeInvite(root.publicKey, teamName);
    const decodedInvite = decodeInvite(inviteBytes);
    if (!decodedInvite.ok) {
      return err('INVALID_NAME', 'Failed to encode team invite', decodedInvite.reason);
    }

    const issuedAt = clampU32(this.clock.nowSec());
    const adminCertBytes = issueCert(
      {
        teamId: root.teamId,
        signingPub: device.signingPublicKey,
        agreementPub: device.agreementPublicKey,
        role: MemberRole.ADMIN,
        issuedAt,
        notAfter: 0,
        name: adminName,
      },
      root.privateKey
    );

    const keyring = new RoomKeyring();
    const defaultRoomKey = generateRoomKey(this.rng);
    keyring.setKey(DEFAULT_ROOM_ID, DEFAULT_ROOM_EPOCH, defaultRoomKey);

    await this.store.set(
      IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED,
      encodeVersionedSeed(root.privateKey)
    );
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_PINNED, inviteBytes);
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_CERT, encodeVersionedBlob(adminCertBytes));
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(keyring));
    this.pendingInvite = null;

    const inviteText = encodeInviteText(inviteBytes);
    this.logger.info('Created team', {
      fingerprint: decodedInvite.invite.fingerprint,
      defaultRoomId: DEFAULT_ROOM_ID,
      defaultEpoch: DEFAULT_ROOM_EPOCH,
    });

    return {
      ok: true,
      value: {
        invite: decodedInvite.invite,
        inviteBytes,
        inviteText,
      },
    };
  }

  /**
   * Parses an invite text for out-of-band fingerprint review.
   * Nothing is persisted or pinned until confirmInvite() is called.
   */
  public parseInvite(text: string): IdentityResult<ParsedInvitePreview> {
    const decoded = decodeInviteText(text);
    if (!decoded.ok) {
      return err('INVALID_INVITE', 'Invalid team invite', decoded.reason);
    }

    this.pendingInvite = decoded.invite;
    this.logger.info('Parsed pending team invite', {
      fingerprint: decoded.invite.fingerprint,
    });

    return {
      ok: true,
      value: {
        teamName: decoded.invite.teamName,
        teamId: bytesToHex(decoded.invite.teamId),
        fingerprint: decoded.invite.fingerprint,
      },
    };
  }

  /**
   * Pins the rootPub from the last parsed invite into storage.
   */
  public async confirmInvite(): Promise<IdentityResult<ParsedInvitePreview>> {
    if (this.pendingInvite === null) {
      return err('NO_PENDING_INVITE', 'No parsed invite waiting for confirmation');
    }

    const invite = this.pendingInvite;
    const pinnedBytes = encodeInvite(invite.rootPub, invite.teamName);

    // Clear any prior team credentials so joining starts cleanly.
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_CERT);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_PINNED, pinnedBytes);
    this.pendingInvite = null;

    this.logger.info('Pinned team root public key', {
      fingerprint: invite.fingerprint,
    });

    return {
      ok: true,
      value: {
        teamName: invite.teamName,
        teamId: bytesToHex(invite.teamId),
        fingerprint: invite.fingerprint,
      },
    };
  }

  /**
   * Generates a proof-of-possession signed JoinRequest for this device.
   */
  public async createJoinRequest(name: string): Promise<IdentityResult<CreatedJoinRequestResult>> {
    if (encodeValidatedName(name) === null) {
      return err(
        'INVALID_NAME',
        'Member name must be 1..32 valid UTF-8 bytes without control chars'
      );
    }

    const deviceRes = await this.ensureDeviceIdentity();
    if (!deviceRes.ok) {
      return deviceRes;
    }

    const requestBytes = encodeJoinRequest(deviceRes.value, name);
    const requestText = encodeJoinRequestText(requestBytes);
    this.logger.info('Created join request', {
      shortId: bytesToHex(deviceRes.value.senderShortId),
    });

    return {
      ok: true,
      value: {
        requestBytes,
        requestText,
      },
    };
  }

  /**
   * Admin-only: verifies JoinRequest proof of possession, issues a MemberCert (notAfter = 0),
   * creates a KeyGrant for every current room key, and returns the WelcomeBundle.
   */
  public async issueWelcome(
    joinRequestText: string,
    role: MemberRoleValue
  ): Promise<IdentityResult<IssuedWelcomeResult>> {
    if (!isValidRole(role)) {
      return err('INVALID_ROLE', 'Invalid member role');
    }

    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }

    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    if (pinnedRes.value === null) {
      return err('NO_PINNED_TEAM', 'No pinned team found on this device');
    }

    const root = teamRootFromSeed(rootSeedRes.value);
    if (!constantTimeEqual(root.publicKey, pinnedRes.value.rootPub)) {
      return err('STORAGE_CORRUPTED', 'Stored root seed does not match pinned team root');
    }

    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return err('STORAGE_CORRUPTED', 'Admin room keyring is missing');
    }

    const reqRes = decodeJoinRequestText(joinRequestText);
    if (!reqRes.ok) {
      return err('INVALID_JOIN_REQUEST', 'Join request verification failed', reqRes.reason);
    }
    const req = reqRes.request;

    const issuedAt = clampU32(this.clock.nowSec());
    const certBytes = issueCert(
      {
        teamId: root.teamId,
        signingPub: req.signingPub,
        agreementPub: req.agreementPub,
        role,
        issuedAt,
        notAfter: 0,
        name: req.name,
      },
      root.privateKey
    );

    const grants: Uint8Array[] = [];
    const roomIds = keyringRes.value.listRoomIds();
    for (const roomId of roomIds) {
      const current = keyringRes.value.getCurrent(roomId);
      if (current === null) {
        continue;
      }
      try {
        const grantBytes = createKeyGrant(
          {
            teamId: root.teamId,
            roomId,
            keyEpoch: current.keyEpoch,
            recipientPeerId: req.peerId,
            recipientAgreementPub: req.agreementPub,
            roomKey: current.key,
          },
          root.privateKey,
          this.rng
        );
        grants.push(grantBytes);
      } catch {
        return err('KEYGRANT_FAILED', 'Failed to wrap room key for recipient');
      }
    }

    const welcomeBytes = encodeWelcome(certBytes, grants);
    const welcomeText = encodeWelcomeText(welcomeBytes);
    this.logger.info('Issued welcome bundle', {
      recipientShortId: bytesToHex(req.senderShortId),
      role,
      grantCount: grants.length,
    });

    return {
      ok: true,
      value: {
        welcomeBytes,
        welcomeText,
        certBytes,
        grants,
        memberName: req.name,
        role,
      },
    };
  }

  /**
   * Verifies a WelcomeBundle against the pinned rootPub and this device's own keys,
   * opens every KeyGrant, and atomically stores keyring + cert only if ALL checks succeed.
   */
  public async acceptWelcome(text: string): Promise<IdentityResult<PublicIdentityState>> {
    const deviceRes = await this.ensureDeviceIdentity();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const device = deviceRes.value;

    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    if (pinnedRes.value === null) {
      return err('NO_PINNED_TEAM', 'No team root is pinned; confirm an invite first');
    }
    const pinned = pinnedRes.value;

    const bundleRes = decodeWelcomeText(text);
    if (!bundleRes.ok) {
      return err('INVALID_WELCOME', 'Invalid welcome bundle', bundleRes.reason);
    }
    const { certBytes, grants } = bundleRes.bundle;

    const nowSec = clampU32(this.clock.nowSec());
    const certRes = verifyCert(certBytes, pinned.rootPub, nowSec);
    if (!certRes.ok) {
      return err('CERT_VERIFICATION_FAILED', 'Certificate verification failed', certRes.reason);
    }
    const cert = certRes.cert;

    if (
      !constantTimeEqual(cert.signingPub, device.signingPublicKey) ||
      !constantTimeEqual(cert.agreementPub, device.agreementPublicKey)
    ) {
      return err('KEY_MISMATCH', 'Certificate keys do not match this device');
    }

    const newKeyring = new RoomKeyring();
    for (let i = 0; i < grants.length; i += 1) {
      const opened = openKeyGrant(grants[i], device, pinned.rootPub);
      if (!opened.ok) {
        return err(
          'KEYGRANT_FAILED',
          `KeyGrant #${i} failed verification or decryption`,
          opened.reason
        );
      }
      newKeyring.setKey(opened.grant.roomId, opened.grant.keyEpoch, opened.grant.roomKey);
    }

    // Atomic commit: persist only after cert, key ownership, and EVERY KeyGrant succeeded.
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(newKeyring));
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_CERT, encodeVersionedBlob(certBytes));

    this.logger.info('Accepted welcome bundle', {
      fingerprint: pinned.fingerprint,
      role: cert.role,
      roomCount: newKeyring.listRoomIds().length,
    });

    return this.getPublicState();
  }

  /**
   * Admin-only: rotates the room key for `roomId` (preserving current + previous epoch)
   * and returns freshly signed KeyGrants for the verified recipient certificates.
   */
  public async rotateRoomKey(
    roomId: number,
    recipientCerts: readonly Uint8Array[]
  ): Promise<IdentityResult<RotatedRoomKeyResult>> {
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }

    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    if (pinnedRes.value === null) {
      return err('NO_PINNED_TEAM', 'No pinned team found on this device');
    }

    const root = teamRootFromSeed(rootSeedRes.value);
    if (!constantTimeEqual(root.publicKey, pinnedRes.value.rootPub)) {
      return err('STORAGE_CORRUPTED', 'Stored root seed does not match pinned team root');
    }

    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null || keyringRes.value.getCurrent(roomId) === null) {
      return err('ROOM_NOT_FOUND', `Room ${roomId} does not exist in keyring`);
    }

    const nowSec = clampU32(this.clock.nowSec());
    const verifiedRecipients: { peerId: Uint8Array; agreementPub: Uint8Array }[] = [];
    for (let i = 0; i < recipientCerts.length; i += 1) {
      const verified = verifyCert(recipientCerts[i], root.publicKey, nowSec);
      if (!verified.ok) {
        return err(
          'INVALID_RECIPIENT',
          `Recipient certificate #${i} failed verification`,
          verified.reason
        );
      }
      verifiedRecipients.push({
        peerId: verified.cert.peerId,
        agreementPub: verified.cert.agreementPub,
      });
    }

    const keyring = keyringRes.value;
    const rotated = keyring.rotateKey(roomId, this.rng);

    const grants: Uint8Array[] = [];
    for (const recipient of verifiedRecipients) {
      try {
        grants.push(
          createKeyGrant(
            {
              teamId: root.teamId,
              roomId,
              keyEpoch: rotated.keyEpoch,
              recipientPeerId: recipient.peerId,
              recipientAgreementPub: recipient.agreementPub,
              roomKey: rotated.key,
            },
            root.privateKey,
            this.rng
          )
        );
      } catch {
        return err('KEYGRANT_FAILED', 'Failed to create rotated KeyGrant for recipient');
      }
    }

    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(keyring));
    this.logger.info('Rotated room key', {
      roomId,
      newEpoch: rotated.keyEpoch,
      recipientCount: grants.length,
    });

    return {
      ok: true,
      value: {
        roomId,
        keyEpoch: rotated.keyEpoch,
        grants,
      },
    };
  }

  /**
   * Admin-only: signs a RevocationRecord (revSeq 1) that removes `revokedPeerId` from the team.
   * Revocation bytes are public; they spread to every member through directory sync.
   * Refuses this device's own peerId so the admin cannot lock itself out.
   */
  public async revokeMember(revokedPeerId: Uint8Array): Promise<IdentityResult<Uint8Array>> {
    if (revokedPeerId.byteLength !== 32) {
      return err('INVALID_PEER', 'peerId must be 32 bytes');
    }
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    if (pinnedRes.value === null) {
      return err('NO_PINNED_TEAM', 'No pinned team found on this device');
    }
    const root = teamRootFromSeed(rootSeedRes.value);
    if (!constantTimeEqual(root.publicKey, pinnedRes.value.rootPub)) {
      return err('STORAGE_CORRUPTED', 'Stored root seed does not match pinned team root');
    }
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    if (deviceRes.value !== null && constantTimeEqual(deviceRes.value.peerId, revokedPeerId)) {
      return err('CANNOT_REVOKE_SELF', 'The admin device cannot revoke itself');
    }

    const revocation = issueRevocation(
      {
        teamId: root.teamId,
        revokedPeerId,
        revSeq: 1,
        issuedAt: clampU32(this.clock.nowSec()),
      },
      root.privateKey
    );
    this.logger.info('Issued member revocation', {
      revokedPeerPrefix: bytesToHex(revokedPeerId).slice(0, 16),
    });
    return { ok: true, value: revocation };
  }

  /** Verified certs of `certs`, minus this device and anything that fails to verify. */
  private filterRecipientCerts(
    certs: readonly Uint8Array[],
    rootPub: Uint8Array,
    selfPeerId: Uint8Array | null
  ): { peerId: Uint8Array; agreementPub: Uint8Array; bytes: Uint8Array }[] {
    const nowSec = clampU32(this.clock.nowSec());
    const out: { peerId: Uint8Array; agreementPub: Uint8Array; bytes: Uint8Array }[] = [];
    const seen = new Set<string>();
    for (const bytes of certs) {
      const v = verifyCert(bytes, rootPub, nowSec);
      if (!v.ok) {
        continue;
      }
      const hex = bytesToHex(v.cert.peerId);
      if (seen.has(hex) || (selfPeerId !== null && constantTimeEqual(v.cert.peerId, selfPeerId))) {
        continue;
      }
      seen.add(hex);
      out.push({ peerId: v.cert.peerId, agreementPub: v.cert.agreementPub, bytes });
    }
    return out;
  }

  /**
   * Admin-only (ADR-036): KeyGrants for the CURRENT epoch of every room, one per verified
   * recipient (self and invalid certs skipped). Used to (re)deliver keys after a rotation.
   */
  public async createCurrentKeyGrants(
    recipientCerts: readonly Uint8Array[]
  ): Promise<IdentityResult<Uint8Array[]>> {
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }
    const root = teamRootFromSeed(rootSeedRes.value);
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return err('STORAGE_CORRUPTED', 'Admin room keyring is missing');
    }
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const recipients = this.filterRecipientCerts(
      recipientCerts,
      root.publicKey,
      deviceRes.value?.peerId ?? null
    );
    const grants: Uint8Array[] = [];
    for (const roomId of keyringRes.value.listRoomIds()) {
      const current = keyringRes.value.getCurrent(roomId);
      if (current === null) {
        continue;
      }
      for (const r of recipients) {
        try {
          grants.push(
            createKeyGrant(
              {
                teamId: root.teamId,
                roomId,
                keyEpoch: current.keyEpoch,
                recipientPeerId: r.peerId,
                recipientAgreementPub: r.agreementPub,
                roomKey: current.key,
              },
              root.privateKey,
              this.rng
            )
          );
        } catch {
          return err('KEYGRANT_FAILED', 'Failed to wrap room key for recipient');
        }
      }
    }
    return { ok: true, value: grants };
  }

  /**
   * Admin-only (ADR-036): rotates every room key and returns grants of the new epochs for the
   * verified recipients (self and invalid certs skipped).
   */
  public async rotateAllRoomKeys(
    recipientCerts: readonly Uint8Array[]
  ): Promise<
    IdentityResult<{ rooms: { roomId: number; keyEpoch: number }[]; grants: Uint8Array[] }>
  > {
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }
    const root = teamRootFromSeed(rootSeedRes.value);
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return err('STORAGE_CORRUPTED', 'Admin room keyring is missing');
    }
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const recipients = this.filterRecipientCerts(
      recipientCerts,
      root.publicKey,
      deviceRes.value?.peerId ?? null
    ).map((r) => r.bytes);
    const rooms: { roomId: number; keyEpoch: number }[] = [];
    const grants: Uint8Array[] = [];
    for (const roomId of keyringRes.value.listRoomIds()) {
      const rotated = await this.rotateRoomKey(roomId, recipients);
      if (!rotated.ok) {
        return rotated;
      }
      rooms.push({ roomId, keyEpoch: rotated.value.keyEpoch });
      grants.push(...rotated.value.grants);
    }
    return { ok: true, value: { rooms, grants } };
  }

  /**
   * Admin-only (ADR-038): adds a channel (room) with a fresh random key at epoch 1. Room ids
   * count up from the highest one held; at most MAX_ROOMS. Members get the key as a KeyGrant.
   */
  public async createRoom(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }>> {
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return err('STORAGE_CORRUPTED', 'Admin room keyring is missing');
    }
    const keyring = keyringRes.value;
    const roomIds = keyring.listRoomIds();
    if (roomIds.length >= MAX_ROOMS) {
      return err('TOO_MANY_ROOMS', `A team has at most ${MAX_ROOMS} channels`);
    }
    const roomId = roomIds.reduce((max, id) => Math.max(max, id), 0) + 1;
    if (roomId > 0xffffffff) {
      return err('TOO_MANY_ROOMS', 'No room id left');
    }
    keyring.setKey(roomId, DEFAULT_ROOM_EPOCH, generateRoomKey(this.rng));
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(keyring));
    this.logger.info('Created room', { roomId });
    return { ok: true, value: { roomId, keyEpoch: DEFAULT_ROOM_EPOCH } };
  }

  /**
   * Member side (ADR-036): opens a KeyGrant addressed to this device (root-signed, team-bound)
   * and stores its room key. `changed` is false when that epoch was already held or is older
   * than both held epochs.
   */
  public async acceptKeyGrant(
    bytes: Uint8Array
  ): Promise<IdentityResult<{ changed: boolean; roomId: number; keyEpoch: number }>> {
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    if (deviceRes.value === null) {
      return err('NO_PINNED_TEAM', 'No device identity');
    }
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    const certRes = await this.readOwnCertBytes();
    if (!certRes.ok) {
      return certRes;
    }
    if (pinnedRes.value === null || certRes.value === null) {
      return err('NO_PINNED_TEAM', 'Not a member of a team');
    }
    const opened = openKeyGrant(bytes, deviceRes.value, pinnedRes.value.rootPub);
    if (!opened.ok) {
      return err('KEYGRANT_FAILED', 'KeyGrant failed verification or decryption', opened.reason);
    }
    const { roomId, keyEpoch, roomKey } = opened.grant;
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    const keyring = keyringRes.value ?? new RoomKeyring();
    const before = keyring.getKey(roomId, keyEpoch);
    if (before !== null && constantTimeEqual(before, roomKey)) {
      return { ok: true, value: { changed: false, roomId, keyEpoch } };
    }
    keyring.setKey(roomId, keyEpoch, roomKey);
    const after = keyring.getKey(roomId, keyEpoch);
    if (after === null) {
      return { ok: true, value: { changed: false, roomId, keyEpoch } }; // older than both held
    }
    await this.store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(keyring));
    this.logger.info('Accepted room key grant', { roomId, keyEpoch });
    return { ok: true, value: { changed: true, roomId, keyEpoch } };
  }

  /**
   * Returns strictly PUBLIC identity state (zero private seeds or room keys).   * If any persisted entry is corrupted, returns STORAGE_CORRUPTED without partially loading.
   */
  public async getPublicState(): Promise<IdentityResult<PublicIdentityState>> {
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    const certBytesRes = await this.readOwnCertBytes();
    if (!certBytesRes.ok) {
      return certBytesRes;
    }
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }

    const device = deviceRes.value;
    const pinned = pinnedRes.value;
    const rootSeed = rootSeedRes.value;
    const certBytes = certBytesRes.value;
    const keyring = keyringRes.value;

    // Cross-validate stored records if present
    if (rootSeed !== null && pinned !== null) {
      const root = teamRootFromSeed(rootSeed);
      if (!constantTimeEqual(root.publicKey, pinned.rootPub)) {
        return err('STORAGE_CORRUPTED', 'Stored root seed does not match pinned team root');
      }
    }

    let verifiedCert = null;
    if (certBytes !== null) {
      if (pinned === null || device === null) {
        return err(
          'STORAGE_CORRUPTED',
          'Stored certificate is missing pinned root or device identity'
        );
      }
      const verified = verifyCert(certBytes, pinned.rootPub, clampU32(this.clock.nowSec()));
      if (!verified.ok) {
        return err(
          'STORAGE_CORRUPTED',
          'Stored member certificate failed verification',
          verified.reason
        );
      }
      if (
        !constantTimeEqual(verified.cert.signingPub, device.signingPublicKey) ||
        !constantTimeEqual(verified.cert.agreementPub, device.agreementPublicKey)
      ) {
        return err('STORAGE_CORRUPTED', 'Stored member certificate does not match device keys');
      }
      verifiedCert = verified.cert;
    }

    const rooms: PublicRoomState[] = [];
    if (keyring !== null) {
      for (const roomId of keyring.listRoomIds()) {
        const current = keyring.getCurrent(roomId);
        if (current !== null) {
          rooms.push({ roomId, epoch: current.keyEpoch });
        }
      }
    }

    const hasCompleteMembership = pinned !== null && verifiedCert !== null && keyring !== null;
    const status = !hasCompleteMembership ? 'none' : rootSeed !== null ? 'admin' : 'member';

    return {
      ok: true,
      value: {
        status,
        teamId: pinned !== null ? bytesToHex(pinned.teamId) : null,
        teamName: pinned !== null ? pinned.teamName : null,
        fingerprint: pinned !== null ? pinned.fingerprint : null,
        name: verifiedCert !== null ? verifiedCert.name : null,
        role: verifiedCert !== null ? verifiedCert.role : null,
        rooms,
        devicePeerId: device !== null ? bytesToHex(device.peerId) : null,
        deviceShortId: device !== null ? bytesToHex(device.senderShortId) : null,
      },
    };
  }

  /**
   * Returns the current pinned TeamInvite (public data) for re-sharing/copying.
   */
  public async getCurrentInvite(): Promise<IdentityResult<CreatedTeamResult | null>> {
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    if (pinnedRes.value === null) {
      return { ok: true, value: null };
    }
    const inviteBytes = encodeInvite(pinnedRes.value.rootPub, pinnedRes.value.teamName);
    return {
      ok: true,
      value: {
        invite: pinnedRes.value,
        inviteBytes,
        inviteText: encodeInviteText(inviteBytes),
      },
    };
  }

  /**
   * Returns the raw bytes of this device's own verified certificate (public data).
   */
  public async getOwnCertBytes(): Promise<IdentityResult<Uint8Array | null>> {
    return this.readOwnCertBytes();
  }

  /**
   * Returns the pinned team root public key (public data).
   */
  public async getPinnedRootPub(): Promise<IdentityResult<Uint8Array | null>> {
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    return {
      ok: true,
      value: pinnedRes.value !== null ? pinnedRes.value.rootPub.slice() : null,
    };
  }

  /**
   * Services-layer-only accessor for SIGMA handshake credentials (includes a copy of
   * device signingPrivateKey alongside verified cert and pinned rootPub).
   * Caller must zeroize `signingPrivateKey` on teardown and NEVER log or store in UI/Zustand.
   */
  public async getHandshakeCredentials(): Promise<IdentityResult<HandshakeCredentials | null>> {
    const deviceRes = await this.readDeviceIdentityIfPresent();
    if (!deviceRes.ok) {
      return deviceRes;
    }
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }
    const certBytesRes = await this.readOwnCertBytes();
    if (!certBytesRes.ok) {
      return certBytesRes;
    }

    const device = deviceRes.value;
    const pinned = pinnedRes.value;
    const certBytes = certBytesRes.value;
    if (device === null || pinned === null || certBytes === null) {
      return { ok: true, value: null };
    }

    const verified = verifyCert(certBytes, pinned.rootPub, clampU32(this.clock.nowSec()));
    if (!verified.ok) {
      return err(
        'STORAGE_CORRUPTED',
        'Stored member certificate failed verification',
        verified.reason
      );
    }
    if (
      !constantTimeEqual(verified.cert.signingPub, device.signingPublicKey) ||
      !constantTimeEqual(verified.cert.agreementPub, device.agreementPublicKey)
    ) {
      return err('STORAGE_CORRUPTED', 'Stored member certificate does not match device keys');
    }

    return {
      ok: true,
      value: {
        signingPrivateKey: device.signingPrivateKey.slice(),
        ownCertBytes: certBytes.slice(),
        rootPub: pinned.rootPub.slice(),
        peerId: device.peerId.slice(),
        shortId: device.senderShortId.slice(),
        teamId: pinned.teamId.slice(),
        role: verified.cert.role,
      },
    };
  }

  /**
   * Internal / engine-bridge accessor for room keys (NOT for UI/Zustand/logs).
   */
  public async getRoomKey(
    roomId: number,
    epoch?: number
  ): Promise<IdentityResult<{ keyEpoch: number; key: Uint8Array } | null>> {
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return { ok: true, value: null };
    }
    if (epoch === undefined) {
      return { ok: true, value: keyringRes.value.getCurrent(roomId) };
    }
    const key = keyringRes.value.getKey(roomId, epoch);
    return { ok: true, value: key !== null ? { keyEpoch: epoch, key } : null };
  }

  /**
   * Lists stored epochs for a room ([current] or [current, previous]). Public metadata only.
   */
  public async listRoomEpochs(roomId: number): Promise<IdentityResult<number[]>> {
    const keyringRes = await this.readKeyring();
    if (!keyringRes.ok) {
      return keyringRes;
    }
    if (keyringRes.value === null) {
      return { ok: true, value: [] };
    }
    return { ok: true, value: keyringRes.value.listEpochs(roomId) };
  }

  /**
   * Admin-only root-key backup export.
   * - mode 'passphrase': kdfId 1, scrypt + HKDF + AES-256-GCM.
   * - mode 'recoveryCode': kdfId 2, fresh 128-bit recovery code + HKDF + AES-256-GCM; the
   *   formatted code is returned once and never stored or logged.
   */
  public async exportRootBackup(
    mode: RootBackupExportMode
  ): Promise<IdentityResult<ExportedRootBackup>> {
    const rootSeedRes = await this.readRootSeed();
    if (!rootSeedRes.ok) {
      return rootSeedRes;
    }
    if (rootSeedRes.value === null) {
      return err('NOT_ADMIN', 'Admin root seed is not present on this device');
    }

    if (mode.kind === 'recoveryCode') {
      const exportedRc = exportBackupWithRecoveryCode(rootSeedRes.value, this.rng);
      if (!exportedRc.ok) {
        return err('BACKUP_FAILED', 'Failed to export root backup', exportedRc.reason);
      }
      exportedRc.recoveryCode.fill(0);
      this.logger.info('Exported encrypted admin root backup', {
        byteLength: exportedRc.data.byteLength,
        kdfId: 2,
      });
      return {
        ok: true,
        value: { file: exportedRc.data, recoveryCode: exportedRc.recoveryCodeText },
      };
    }

    const exported = await exportBackup(rootSeedRes.value, mode.passphrase, this.rng, mode.params);
    if (!exported.ok) {
      return err('BACKUP_FAILED', 'Failed to export root backup', exported.reason);
    }

    this.logger.info('Exported encrypted admin root backup', {
      byteLength: exported.data.byteLength,
      kdfId: 1,
    });
    return { ok: true, value: { file: exported.data } };
  }

  /**
   * Async root-key backup import. Accepts either secret type: a passphrase (kdfId 1) or a
   * recovery code (kdfId 2). A bare string is interpreted according to the file's kdfId.
   * If a team root is already pinned, verifies it matches before storing the root seed.
   */
  public async importRootBackup(
    file: Uint8Array,
    secret: string | BackupSecret
  ): Promise<IdentityResult<ImportedRootBackupResult>> {
    const pinnedRes = await this.readPinnedInvite();
    if (!pinnedRes.ok) {
      return pinnedRes;
    }

    const imported = await importBackup(file, secret);
    if (!imported.ok) {
      const detail =
        imported.codeError !== undefined
          ? `${imported.reason}:${imported.codeError}`
          : imported.reason;
      return err('BACKUP_FAILED', 'Failed to decrypt or verify root backup', detail);
    }
    if (imported.rootPrivateKey.byteLength !== ED25519_KEY_SIZE) {
      return err('BACKUP_FAILED', 'Decrypted backup payload has unexpected key length');
    }

    const root = teamRootFromSeed(imported.rootPrivateKey);
    if (pinnedRes.value !== null && !constantTimeEqual(root.publicKey, pinnedRes.value.rootPub)) {
      return err(
        'BACKUP_ROOT_MISMATCH',
        'Imported root key does not match the currently pinned team'
      );
    }

    await this.store.set(
      IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED,
      encodeVersionedSeed(root.privateKey)
    );

    const fingerprint = formatTeamFingerprint(root.teamId);
    this.logger.info('Imported admin root backup', { fingerprint });

    return {
      ok: true,
      value: {
        teamId: bytesToHex(root.teamId),
        fingerprint,
        rootPub: root.publicKey,
      },
    };
  }

  /**
   * Admin-only (ADR-062): makes a complete member on this phone: fresh device keys, a certificate
   * and the current room keys. Nothing is stored here; the result is SECRET.
   */
  public async createMemberAccount(
    name: string,
    role: MemberRoleValue
  ): Promise<IdentityResult<CreatedAccountResult>> {
    if (encodeValidatedName(name) === null) {
      return err('INVALID_NAME', 'The name must be 1 to 32 bytes long, without control characters');
    }
    if (role !== MemberRole.MEMBER && role !== MemberRole.SUPERVISOR) {
      return err('INVALID_ROLE', 'An account is for a member or a supervisor');
    }
    const invite = await this.getCurrentInvite();
    if (!invite.ok) {
      return invite;
    }
    if (invite.value === null) {
      return err('NO_PINNED_TEAM', 'No pinned team found on this device');
    }
    const device = generateDeviceIdentity(this.rng);
    const welcome = await this.issueWelcome(
      encodeJoinRequestText(encodeJoinRequest(device, name)),
      role
    );
    if (!welcome.ok) {
      return welcome;
    }
    return {
      ok: true,
      value: {
        keys: {
          signSeed: device.signingPrivateKey,
          agreeSeed: device.agreementPrivateKey,
          inviteBytes: invite.value.inviteBytes,
          welcomeBytes: welcome.value.welcomeBytes,
        },
        certBytes: welcome.value.certBytes,
        peerIdHex: bytesToHex(device.peerId),
      },
    };
  }

  private openAccount(
    keys: AccountKeys
  ): IdentityResult<{ certBytes: Uint8Array; pinnedBytes: Uint8Array; keyring: RoomKeyring }> {
    const device = deviceIdentityFromSeeds(keys.signSeed, keys.agreeSeed);
    const invite = decodeInvite(keys.inviteBytes);
    if (!invite.ok) {
      return err('INVALID_INVITE', 'The account has no valid team', invite.reason);
    }
    const bundle = decodeWelcome(keys.welcomeBytes);
    if (!bundle.ok) {
      return err('INVALID_WELCOME', 'The account is damaged', bundle.reason);
    }
    const { rootPub, teamName } = invite.invite;
    const cert = verifyCert(bundle.bundle.certBytes, rootPub, clampU32(this.clock.nowSec()));
    if (!cert.ok) {
      return err('CERT_VERIFICATION_FAILED', 'Certificate verification failed', cert.reason);
    }
    if (
      !constantTimeEqual(cert.cert.signingPub, device.signingPublicKey) ||
      !constantTimeEqual(cert.cert.agreementPub, device.agreementPublicKey)
    ) {
      return err('KEY_MISMATCH', 'Certificate keys do not match the account');
    }
    const keyring = new RoomKeyring();
    for (const bytes of bundle.bundle.grants) {
      const grant = openKeyGrant(bytes, device, rootPub);
      if (!grant.ok) {
        return err('KEYGRANT_FAILED', 'A room key of the account cannot be opened', grant.reason);
      }
      keyring.setKey(grant.grant.roomId, grant.grant.keyEpoch, grant.grant.roomKey);
    }
    return {
      ok: true,
      value: {
        certBytes: bundle.bundle.certBytes,
        pinnedBytes: encodeInvite(rootPub, teamName),
        keyring,
      },
    };
  }

  /** Checks an account completely without storing anything (ADR-062). */
  public checkAccount(keys: AccountKeys): IdentityResult<true> {
    const res = this.openAccount(keys);
    return res.ok ? { ok: true, value: true } : res;
  }

  /**
   * Turns this phone into the member of a login card (ADR-062). Refuses while it holds another
   * membership: the caller wipes that first, after checkAccount().
   */
  public async acceptAccount(keys: AccountKeys): Promise<IdentityResult<PublicIdentityState>> {
    const res = this.openAccount(keys);
    if (!res.ok) {
      return res;
    }
    const root = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED);
    const cert = await this.safeRead(IDENTITY_STORAGE_KEYS.TEAM_CERT);
    if (root.status !== 'absent' || cert.status !== 'absent') {
      return err('ALREADY_IN_TEAM', 'This phone is already a member of a team');
    }
    const { store } = this;
    await store.set(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED, encodeVersionedSeed(keys.signSeed));
    await store.set(IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED, encodeVersionedSeed(keys.agreeSeed));
    await store.set(IDENTITY_STORAGE_KEYS.TEAM_PINNED, res.value.pinnedBytes);
    await store.set(IDENTITY_STORAGE_KEYS.TEAM_KEYRING, encodeKeyring(res.value.keyring));
    // Last: without it the phone counts as "no team", so a break in between can be repeated.
    await store.set(IDENTITY_STORAGE_KEYS.TEAM_CERT, encodeVersionedBlob(res.value.certBytes));
    this.pendingInvite = null;
    this.logger.info('Logged in with an account');
    return this.getPublicState();
  }

  /**
   * Deletes all identity and team keys from storage and clears any pending invite.
   */
  public async wipe(): Promise<void> {
    this.pendingInvite = null;
    await this.store.delete(IDENTITY_STORAGE_KEYS.DEVICE_SIGN_SEED);
    await this.store.delete(IDENTITY_STORAGE_KEYS.DEVICE_AGREE_SEED);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_PINNED);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_CERT);
    await this.store.delete(IDENTITY_STORAGE_KEYS.TEAM_KEYRING);
    this.logger.info('Wiped all stored identity data');
  }
}
