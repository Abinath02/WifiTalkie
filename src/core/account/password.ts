import { scryptAsync } from '@noble/hashes/scrypt.js';

import {
  DOMAIN_LABELS,
  asciiToBytes,
  concatBytes,
  constantTimeEqual,
  hkdfSha256,
  utf8ToBytes,
  type RandomSource,
} from '../crypto';

/** Passwords, usernames and the slow key derivation of the login (ADR-062). Never log any of it. */
export interface PasswordParams {
  log2N: number;
  r: number;
  p: number;
}

export type PasswordKdf = (
  password: Uint8Array,
  salt: Uint8Array,
  params: PasswordParams
) => Promise<Uint8Array>;

export const PASSWORD_PARAMS: PasswordParams = { log2N: 15, r: 8, p: 1 };
export const PASSWORD_SALT_SIZE = 16;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 64;
export const USERNAME_MAX_LENGTH = 20;

/** The same scrypt in JavaScript: for tests and computers. A phone takes over 10 s for it. */
export const jsPasswordKdf: PasswordKdf = (password, salt, { log2N, r, p }) =>
  scryptAsync(password, salt, { N: 2 ** log2N, r, p, dkLen: 32, asyncTick: 10 });

/** Limits for parameters that come from outside, so that a card cannot stall or crash the phone. */
export function passwordParamsOk({ log2N, r, p }: PasswordParams): boolean {
  return Number.isInteger(log2N) && log2N >= 10 && log2N <= 16 && r === 8 && p === 1;
}

/** 3 to 20 of a-z 0-9 . _ - starting with a letter or digit; null when it is not valid. */
export function normalizeUsername(text: string): string | null {
  const name = text.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{2,19}$/.test(name) ? name : null;
}

/** A free username made from a person's name: "Ravi Kumar" -> "ravi.kumar". */
export function suggestUsername(name: string, taken: ReadonlySet<string>): string {
  const base = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, USERNAME_MAX_LENGTH - 3)
    .replace(/\.+$/, '');
  const stem = base.length >= 3 ? base : `user${base}`;
  for (let i = 1; ; i += 1) {
    const candidate = i === 1 ? stem : `${stem}${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function normalizePassword(text: string): string {
  return text.normalize('NFKC');
}

/** Null when the password can be used, else what is wrong with it. */
export function passwordProblem(text: string, username?: string): string | null {
  const length = Array.from(normalizePassword(text)).length;
  if (length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (length > PASSWORD_MAX_LENGTH) return `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
  const lower = text.toLowerCase();
  if (new Set(lower).size < 4) return 'Use more different characters.';
  if (username !== undefined && username.length >= 3 && lower.includes(username)) {
    return 'Do not use the username in the password.';
  }
  return null;
}

/** No i, l, o, u: easy to read aloud and to type. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** 60 random bits as "k7pm-3wqd-9xta". */
export function generatePassword(rng: RandomSource): string {
  const chars = Array.from(rng.bytes(12), (b) => ALPHABET[b & 31]);
  return [0, 4, 8].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

export async function derivePasswordKey(
  password: string,
  username: string,
  salt: Uint8Array,
  params: PasswordParams,
  label: typeof DOMAIN_LABELS.ACCOUNT | typeof DOMAIN_LABELS.LOGIN,
  kdf: PasswordKdf
): Promise<Uint8Array> {
  const slow = await kdf(utf8ToBytes(normalizePassword(password)), salt, params);
  const info = concatBytes(asciiToBytes(label), new Uint8Array([0]), asciiToBytes(username));
  const key = hkdfSha256(slow, salt, info, 32);
  slow.fill(0);
  return key;
}

/** What a phone keeps to check the password later: a salted slow hash, never the password. */
export interface PasswordCheck {
  salt: Uint8Array;
  params: PasswordParams;
  hash: Uint8Array;
}

export async function makePasswordCheck(
  password: string,
  username: string,
  rng: RandomSource,
  kdf: PasswordKdf,
  params: PasswordParams = PASSWORD_PARAMS
): Promise<PasswordCheck> {
  const salt = rng.bytes(PASSWORD_SALT_SIZE);
  const hash = await derivePasswordKey(password, username, salt, params, DOMAIN_LABELS.LOGIN, kdf);
  return { salt, params, hash };
}

export async function checkPassword(
  check: PasswordCheck,
  password: string,
  username: string,
  kdf: PasswordKdf
): Promise<boolean> {
  const { salt, params, hash } = check;
  const got = await derivePasswordKey(password, username, salt, params, DOMAIN_LABELS.LOGIN, kdf);
  return got.byteLength === hash.byteLength && constantTimeEqual(got, hash);
}
