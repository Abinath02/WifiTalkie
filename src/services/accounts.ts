import {
  LOGIN_CARD_VALID_SEC,
  PASSWORD_PARAMS,
  checkPassword,
  generatePassword,
  makePasswordCheck,
  normalizeUsername,
  openLoginCard,
  passwordProblem,
  sealLoginCard,
  type LoginCardError,
  type PasswordCheck,
  type PasswordKdf,
  type PasswordParams,
} from '../core/account';
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToUtf8Strict,
  utf8ToBytes,
  type RandomSource,
} from '../core/crypto';
import { isFieldId, type FieldId } from '../core/fields';
import type {
  AccountKeys,
  CreatedAccountResult,
  IdentityResult,
  MemberRoleValue,
  PublicIdentityState,
  SecretStore,
} from '../core/identity';
import { createLogger, type Logger } from '../core/logger';

/** Secret store entry with the password check of this phone's own login. */
export const LOGIN_SECRET_KEY = 'account.login';
/** Preference keys (nothing secret). */
export const LOGIN_LOCKED_KEY = 'login_locked_v1';
export const LOGIN_ENTERED_KEY = 'login_entered_v1';
export const ACCOUNTS_KEY = 'accounts_v1';

const FREE_TRIES = 5;
const WAIT_MS = 30_000;

/** What the admin's phone remembers about an account it made. No password, no keys. */
export interface AccountRecord {
  peerIdHex: string;
  username: string;
  name: string;
  field: FieldId;
  role: MemberRoleValue;
  createdAt: number;
  expiresAt: number;
  /** When this phone first saw the account online; null while the card is unused. */
  seenAt: number | null;
}

export interface NewAccount {
  name: string;
  username: string;
  password: string;
  field: FieldId;
  role: MemberRoleValue;
  /** The account whose login this one replaces; it is removed from the team afterwards. */
  replaces?: string;
}

export interface OwnLogin {
  username: string;
  field: FieldId | null;
}

export type AccountResult<T> = { ok: true; value: T } | { ok: false; message: string };

export interface AccountServiceDeps {
  secrets: SecretStore;
  prefs: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string | null): Promise<boolean>;
  };
  identity: {
    getPublicState(): Promise<IdentityResult<PublicIdentityState>>;
    createMemberAccount(
      name: string,
      role: MemberRoleValue
    ): Promise<IdentityResult<CreatedAccountResult>>;
    checkAccount(keys: AccountKeys): IdentityResult<true>;
    acceptAccount(keys: AccountKeys): Promise<IdentityResult<PublicIdentityState>>;
  };
  /** Stops the engine and deletes the team, its keys and its chat from this phone. */
  wipeTeam(): Promise<void>;
  /** Puts a new member's certificate into the team directory. */
  addMemberCert(certBytes: Uint8Array): Promise<unknown>;
  /** Null on success, else what went wrong. */
  revoke(peerIdHex: string): Promise<string | null>;
  kdf: PasswordKdf;
  rng: RandomSource;
  nowMs(): number;
  params?: PasswordParams;
  logger?: Logger;
}

const CARD_ERRORS: Record<LoginCardError, string> = {
  NOT_A_CARD: 'That is not a WifiTalkie login card. Scan it again, or ask your admin.',
  UNSUPPORTED: 'This card needs a newer version of the app.',
  WRONG_LOGIN: 'The username or the password does not fit this card.',
  EXPIRED: 'This login card is too old. Ask your admin for a new one.',
};

const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });

function parseLogin(bytes: Uint8Array): (OwnLogin & { check: PasswordCheck }) | null {
  try {
    const o = JSON.parse(bytesToUtf8Strict(bytes) ?? '') as Record<string, unknown>;
    const salt = base64UrlDecode(String(o.salt));
    const hash = base64UrlDecode(String(o.hash));
    const username = normalizeUsername(String(o.username));
    if (o.v !== 1 || salt === null || hash === null || username === null) return null;
    const params = { log2N: Number(o.log2N), r: Number(o.r), p: Number(o.p) };
    return { username, field: isFieldId(o.field) ? o.field : null, check: { salt, params, hash } };
  } catch {
    return null;
  }
}

function parseAccounts(text: string | null): { teamId: string; accounts: AccountRecord[] } | null {
  if (text === null) return null;
  try {
    const o = JSON.parse(text) as { teamId?: unknown; accounts?: unknown };
    if (typeof o.teamId !== 'string' || !Array.isArray(o.accounts)) return null;
    const accounts = (o.accounts as AccountRecord[]).filter(
      (a) =>
        typeof a.peerIdHex === 'string' &&
        typeof a.username === 'string' &&
        typeof a.name === 'string' &&
        isFieldId(a.field)
    );
    return { teamId: o.teamId, accounts };
  } catch {
    return null;
  }
}

/**
 * Login and accounts without a server (ADR-062). The admin's phone makes an account: the keys and
 * the certificate of a member, encrypted with the username and password into a login card. The
 * new phone opens the card. "Log out" locks this phone behind the same password.
 * Passwords and cards are never logged, stored or kept in a zustand store.
 */
export class AccountService {
  private readonly deps: AccountServiceDeps;
  private readonly log: Logger;
  private wrongTries = 0;
  private waitUntilMs = 0;

  public constructor(deps: AccountServiceDeps) {
    this.deps = deps;
    this.log = deps.logger ?? createLogger('services/accounts');
  }

  private get params(): PasswordParams {
    return this.deps.params ?? PASSWORD_PARAMS;
  }

  /** This phone's own login, null when it has none (or it cannot be read). */
  public async ownLogin(): Promise<OwnLogin | null> {
    const login = await this.readLogin();
    return login === null ? null : { username: login.username, field: login.field };
  }

  private async readLogin(): Promise<ReturnType<typeof parseLogin>> {
    try {
      const bytes = await this.deps.secrets.get(LOGIN_SECRET_KEY);
      return bytes === null ? null : parseLogin(bytes);
    } catch {
      return null;
    }
  }

  /** Sets or changes the password that opens this phone after "Log out". */
  public async setOwnLogin(
    usernameText: string,
    password: string,
    field: FieldId | null
  ): Promise<AccountResult<OwnLogin>> {
    const username = normalizeUsername(usernameText);
    if (username === null) return fail(USERNAME_HELP);
    const problem = passwordProblem(password, username);
    if (problem !== null) return fail(problem);
    try {
      const { rng, kdf, secrets } = this.deps;
      const check = await makePasswordCheck(password, username, rng, kdf, this.params);
      const json = JSON.stringify({
        v: 1,
        username,
        field,
        salt: base64UrlEncode(check.salt),
        hash: base64UrlEncode(check.hash),
        ...check.params,
      });
      await secrets.set(LOGIN_SECRET_KEY, utf8ToBytes(json));
      return { ok: true, value: { username, field } };
    } catch {
      this.log.warn('Could not store the login');
      return fail('The password could not be saved on this phone.');
    }
  }

  /** Opens this phone after "Log out". After five wrong passwords every try waits 30 s. */
  public async unlock(usernameText: string, password: string): Promise<AccountResult<OwnLogin>> {
    const wait = this.waitUntilMs - this.deps.nowMs();
    if (wait > 0) return fail(`Too many wrong tries. Wait ${Math.ceil(wait / 1000)} seconds.`);
    const login = await this.readLogin();
    // Nothing to check against: never keep someone out of the SOS button because of that.
    if (login === null) {
      await this.deps.prefs.set(LOGIN_LOCKED_KEY, null);
      return { ok: true, value: { username: '', field: null } };
    }
    let good = false;
    try {
      good =
        (await checkPassword(login.check, password, login.username, this.deps.kdf)) &&
        normalizeUsername(usernameText) === login.username;
    } catch {
      good = false;
    }
    if (!good) {
      this.wrongTries += 1;
      if (this.wrongTries >= FREE_TRIES) this.waitUntilMs = this.deps.nowMs() + WAIT_MS;
      return fail('Wrong username or password.');
    }
    this.wrongTries = 0;
    await this.deps.prefs.set(LOGIN_LOCKED_KEY, null);
    return { ok: true, value: { username: login.username, field: login.field } };
  }

  /** Changes the password; the old one is asked for, so that a phone left open is not enough. */
  public async changePassword(current: string, next: string): Promise<AccountResult<OwnLogin>> {
    const own = await this.ownLogin();
    if (own === null) return fail('Set a password first.');
    const checked = await this.unlock(own.username, current);
    if (!checked.ok) {
      return checked.message.startsWith('Wrong') ? fail('The current password is wrong.') : checked;
    }
    return this.setOwnLogin(own.username, next, own.field);
  }

  /** Takes over the account of a login card. Another team on this phone is deleted by it. */
  public async loginWithCard(
    card: string,
    username: string,
    password: string
  ): Promise<AccountResult<OwnLogin>> {
    const { kdf, identity, nowMs } = this.deps;
    // The team's root key may exist only here: a login must never delete it.
    const before = await identity.getPublicState();
    if (!before.ok) return fail('The keys on this phone cannot be read now. Restart the app.');
    if (before.value.status === 'admin') {
      return fail('This phone is the admin of a team. A login card would delete that team.');
    }
    const opened = await openLoginCard(card, username, password, Math.floor(nowMs() / 1000), kdf);
    if (!opened.ok) return fail(CARD_ERRORS[opened.reason]);
    const { account } = opened;
    const checked = identity.checkAccount(account.keys);
    if (!checked.ok) {
      this.log.warn('Login card refused', { code: checked.error.code });
      return fail('This login card is damaged. Ask your admin for a new one.');
    }
    // Only now, with a card that surely works, is the old team deleted.
    await this.deps.wipeTeam();
    const accepted = await identity.acceptAccount(account.keys);
    account.keys.signSeed.fill(0);
    account.keys.agreeSeed.fill(0);
    if (!accepted.ok) {
      this.log.warn('Login failed', { code: accepted.error.code });
      return fail('The account could not be saved on this phone. Try again.');
    }
    const field = isFieldId(account.field) ? account.field : null;
    const own = await this.setOwnLogin(account.username, password, field);
    this.wrongTries = 0;
    return { ok: true, value: own.ok ? own.value : { username: account.username, field } };
  }

  /** The accounts this phone made for its current team, newest first. */
  public async accounts(): Promise<AccountRecord[]> {
    try {
      const state = await this.deps.identity.getPublicState();
      const saved = parseAccounts(await this.deps.prefs.get(ACCOUNTS_KEY));
      return state.ok && saved !== null && saved.teamId === state.value.teamId
        ? saved.accounts
        : [];
    } catch {
      return [];
    }
  }

  private async saveAccounts(accounts: AccountRecord[]): Promise<boolean> {
    const state = await this.deps.identity.getPublicState();
    if (!state.ok || state.value.teamId === null) return false;
    const json = JSON.stringify({ teamId: state.value.teamId, accounts });
    return this.deps.prefs.set(ACCOUNTS_KEY, json);
  }

  public generatePassword(): string {
    return generatePassword(this.deps.rng);
  }

  /**
   * Admin only: makes an account. Resolves the login card, which is returned once and not kept.
   * The certificate can only be made with the team's root key, so other phones cannot do it.
   */
  public async createAccount(
    input: NewAccount
  ): Promise<AccountResult<{ card: string; record: AccountRecord; warning: string | null }>> {
    const username = normalizeUsername(input.username);
    if (username === null) return fail(USERNAME_HELP);
    const problem = passwordProblem(input.password, username);
    if (problem !== null) return fail(problem);
    let existing = await this.accounts();
    if (
      existing.some((a) => a.username === username && a.peerIdHex !== input.replaces) ||
      (await this.ownLogin())?.username === username
    ) {
      return fail(`The username ${username} is taken.`);
    }

    // First the old login ends, which also changes the room keys: the new card holds the new ones.
    const { replaces } = input;
    if (replaces !== undefined) {
      const error = await this.deps.revoke(replaces);
      if (error !== null) return fail(error);
      existing = existing.filter((a) => a.peerIdHex !== replaces);
    }

    const made = await this.deps.identity.createMemberAccount(input.name.trim(), input.role);
    if (!made.ok) {
      return fail(
        made.error.code === 'NOT_ADMIN' ? 'Only the team admin can do this.' : made.error.message
      );
    }
    const { keys, certBytes, peerIdHex } = made.value;
    const createdAt = Math.floor(this.deps.nowMs() / 1000);
    const expiresAt = createdAt + LOGIN_CARD_VALID_SEC;
    let card: string;
    try {
      const { rng, kdf } = this.deps;
      const account = { username, field: input.field, createdAt, expiresAt, keys };
      card = await sealLoginCard(account, input.password, rng, kdf, this.params);
    } catch {
      return fail('The login card could not be made.');
    } finally {
      keys.signSeed.fill(0);
      keys.agreeSeed.fill(0);
    }

    const record: AccountRecord = {
      peerIdHex,
      username,
      name: input.name.trim(),
      field: input.field,
      role: input.role,
      createdAt,
      expiresAt,
      seenAt: null,
    };
    await this.deps.addMemberCert(certBytes);
    const saved = await this.saveAccounts([record, ...existing]);
    const warning = saved
      ? null
      : 'The account works, but the list on this phone could not be saved.';
    this.log.info('Account created', { shortId: peerIdHex.slice(0, 8) });
    return { ok: true, value: { card, record, warning } };
  }

  /** Admin only: ends an account for good. */
  public async removeAccount(peerIdHex: string): Promise<string | null> {
    const error = await this.deps.revoke(peerIdHex);
    if (error !== null) return error;
    await this.saveAccounts((await this.accounts()).filter((a) => a.peerIdHex !== peerIdHex));
    return null;
  }

  /** Notes which accounts are in use. Resolves true when something changed. */
  public async markSeen(peerIdsHex: ReadonlySet<string>): Promise<boolean> {
    const accounts = await this.accounts();
    const fresh = accounts.filter((a) => a.seenAt === null && peerIdsHex.has(a.peerIdHex));
    if (fresh.length === 0) return false;
    const seenAt = Math.floor(this.deps.nowMs() / 1000);
    return this.saveAccounts(accounts.map((a) => (fresh.includes(a) ? { ...a, seenAt } : a)));
  }

  /** Forgets this phone's own login and account list (used when its team is deleted). */
  public async forget(): Promise<void> {
    try {
      await this.deps.secrets.delete(LOGIN_SECRET_KEY);
    } catch {
      this.log.warn('Could not delete the login');
    }
    await this.deps.prefs.set(LOGIN_LOCKED_KEY, null);
    await this.deps.prefs.set(ACCOUNTS_KEY, null);
  }
}

const USERNAME_HELP = 'A username has 3 to 20 letters, digits, dots, - or _ and no spaces.';
