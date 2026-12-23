import {
  AES_GCM_NONCE_SIZE,
  AES_GCM_TAG_SIZE,
  DOMAIN_LABELS,
  aes256GcmOpen,
  aes256GcmSeal,
  asciiToBytes,
  base64UrlDecode,
  base64UrlEncode,
  concatBytes,
  constantTimeEqual,
  type RandomSource,
} from '../crypto';
import type { AccountKeys } from '../identity';
import {
  PASSWORD_PARAMS,
  PASSWORD_SALT_SIZE,
  derivePasswordKey,
  normalizeUsername,
  passwordParamsOk,
  type PasswordKdf,
  type PasswordParams,
} from './password';

/**
 * The login card (ADR-062): one account, encrypted with its username and password, shown as a QR
 * code or sent as text. Layout: magic(4) | log2N | r | p | salt(16) | nonce(12) | AES-256-GCM.
 * Whoever has the card AND the password can take the account.
 */
export const LOGIN_CARD_PREFIX = 'WTACC1:';
export const LOGIN_CARD_VALID_SEC = 7 * 24 * 3600;
const MAGIC = asciiToBytes('WTA1');
const HEADER_SIZE = 4 + 3 + PASSWORD_SALT_SIZE + AES_GCM_NONCE_SIZE;
const CONTENT_VERSION = 1;
const MAX_CARD_BYTES = 4096;

export interface LoginAccount {
  username: string;
  /** Field id, "" when none (core/fields). */
  field: string;
  createdAt: number;
  expiresAt: number;
  keys: AccountKeys;
}

export type LoginCardError =
  /** Not a login card, or damaged. */
  | 'NOT_A_CARD'
  /** Made by a newer app. */
  | 'UNSUPPORTED'
  /** Wrong username or password (or changed bytes: the two look the same). */
  | 'WRONG_LOGIN'
  | 'EXPIRED';

export type OpenLoginCardResult =
  { ok: true; account: LoginAccount } | { ok: false; reason: LoginCardError };

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > 0xffff) throw new RangeError('Part too long');
  return concatBytes(new Uint8Array([bytes.byteLength >> 8, bytes.byteLength & 0xff]), bytes);
}

function encodeContent(a: LoginAccount): Uint8Array {
  if (a.keys.signSeed.byteLength !== 32 || a.keys.agreeSeed.byteLength !== 32) {
    throw new RangeError('Seeds must be 32 bytes');
  }
  return concatBytes(
    new Uint8Array([CONTENT_VERSION]),
    u32(a.createdAt),
    u32(a.expiresAt),
    lengthPrefixed(asciiToBytes(a.username)),
    lengthPrefixed(asciiToBytes(a.field)),
    a.keys.signSeed,
    a.keys.agreeSeed,
    lengthPrefixed(a.keys.inviteBytes),
    lengthPrefixed(a.keys.welcomeBytes)
  );
}

function decodeContent(bytes: Uint8Array): LoginAccount | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 9;
  const take = (n: number): Uint8Array => {
    if (at + n > bytes.byteLength) throw new RangeError('Short content');
    at += n;
    return bytes.slice(at - n, at);
  };
  const part = () => {
    const [hi, lo] = take(2);
    return take((hi << 8) | lo);
  };
  const ascii = () => String.fromCharCode(...part());
  try {
    const createdAt = view.getUint32(1, false);
    const expiresAt = view.getUint32(5, false);
    const username = ascii();
    const field = ascii();
    const signSeed = take(32);
    const agreeSeed = take(32);
    const inviteBytes = part();
    const welcomeBytes = part();
    if (at !== bytes.byteLength || normalizeUsername(username) !== username) return null;
    const keys = { signSeed, agreeSeed, inviteBytes, welcomeBytes };
    return { username, field, createdAt, expiresAt, keys };
  } catch {
    return null;
  }
}

export async function sealLoginCard(
  account: LoginAccount,
  password: string,
  rng: RandomSource,
  kdf: PasswordKdf,
  params: PasswordParams = PASSWORD_PARAMS
): Promise<string> {
  const salt = rng.bytes(PASSWORD_SALT_SIZE);
  const nonce = rng.bytes(AES_GCM_NONCE_SIZE);
  const header = concatBytes(
    MAGIC,
    new Uint8Array([params.log2N, params.r, params.p]),
    salt,
    nonce
  );
  const { username } = account;
  const key = await derivePasswordKey(password, username, salt, params, DOMAIN_LABELS.ACCOUNT, kdf);
  const content = encodeContent(account);
  const sealed = aes256GcmSeal(key, nonce, content, header);
  key.fill(0);
  content.fill(0);
  return LOGIN_CARD_PREFIX + base64UrlEncode(concatBytes(header, sealed));
}

/** True when the text looks like a login card; it is checked only when it is opened. */
export function isLoginCardText(text: string): boolean {
  return text.trim().startsWith(LOGIN_CARD_PREFIX);
}

/** Never throws, also for hostile text. `username` in any case, with spaces around it. */
export async function openLoginCard(
  text: string,
  usernameText: string,
  password: string,
  nowSec: number,
  kdf: PasswordKdf
): Promise<OpenLoginCardResult> {
  const trimmed = text.trim();
  const fail = (reason: LoginCardError): OpenLoginCardResult => ({ ok: false, reason });
  if (!isLoginCardText(trimmed) || trimmed.length > MAX_CARD_BYTES * 2) return fail('NOT_A_CARD');
  const bytes = base64UrlDecode(trimmed.slice(LOGIN_CARD_PREFIX.length));
  if (bytes === null || bytes.byteLength <= HEADER_SIZE + AES_GCM_TAG_SIZE) {
    return fail('NOT_A_CARD');
  }
  if (!constantTimeEqual(bytes.slice(0, 4), MAGIC)) return fail('NOT_A_CARD');
  const params = { log2N: bytes[4], r: bytes[5], p: bytes[6] };
  if (!passwordParamsOk(params)) return fail('UNSUPPORTED');
  const username = normalizeUsername(usernameText);
  if (username === null) return fail('WRONG_LOGIN');

  const header = bytes.slice(0, HEADER_SIZE);
  const salt = header.slice(7, 7 + PASSWORD_SALT_SIZE);
  const nonce = header.slice(7 + PASSWORD_SALT_SIZE);
  let content: Uint8Array;
  try {
    const key = await derivePasswordKey(
      password,
      username,
      salt,
      params,
      DOMAIN_LABELS.ACCOUNT,
      kdf
    );
    const opened = aes256GcmOpen(key, nonce, bytes.slice(HEADER_SIZE), header);
    key.fill(0);
    if (opened === null) return fail('WRONG_LOGIN');
    content = opened;
  } catch {
    return fail('WRONG_LOGIN');
  }
  if (content[0] !== CONTENT_VERSION) return fail('UNSUPPORTED');
  const account = decodeContent(content);
  if (account === null || account.username !== username) return fail('NOT_A_CARD');
  // A wrong clock on a phone without a network must not lock people out by a few hours.
  if (nowSec > account.expiresAt + 12 * 3600) return fail('EXPIRED');
  return { ok: true, account };
}
