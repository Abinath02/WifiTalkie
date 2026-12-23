import { jsPasswordKdf } from '../../core/account';
import type { RandomSource } from '../../core/crypto';
import {
  IDENTITY_STORAGE_KEYS,
  IdentityService,
  MemberRole,
  type SecretStore,
} from '../../core/identity';
import { addLogSink, type LogEntry } from '../../core/logger';
import {
  ACCOUNTS_KEY,
  AccountService,
  LOGIN_LOCKED_KEY,
  LOGIN_SECRET_KEY,
  type AccountServiceDeps,
  type NewAccount,
} from '../accounts';

let state = 77;
const rng: RandomSource = {
  bytes: (n) =>
    Uint8Array.from({ length: n }, () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 16) & 0xff;
    }),
};

class MemorySecrets implements SecretStore {
  readonly map = new Map<string, Uint8Array>();
  get = async (key: string) => this.map.get(key)?.slice() ?? null;
  set = async (key: string, value: Uint8Array) => void this.map.set(key, value.slice());
  delete = async (key: string) => void this.map.delete(key);
}

const START_MS = 1_790_000_000_000;

/** One phone: its real identity service and an account service on top. */
function phone(overrides: Partial<AccountServiceDeps> = {}) {
  const secrets = new MemorySecrets();
  const prefs = new Map<string, string>();
  const clock = { ms: START_MS };
  const identity = new IdentityService({
    store: secrets,
    rng,
    clock: { nowSec: () => Math.floor(clock.ms / 1000) },
  });
  const revoked: string[] = [];
  const certs: Uint8Array[] = [];
  const wipe = jest.fn(() => identity.wipe());
  const accounts = new AccountService({
    secrets,
    prefs: {
      get: async (key) => prefs.get(key) ?? null,
      set: async (key, value) => {
        if (value === null) prefs.delete(key);
        else prefs.set(key, value);
        return true;
      },
    },
    identity,
    wipeTeam: wipe,
    addMemberCert: async (bytes) => certs.push(bytes),
    revoke: async (peerIdHex) => {
      revoked.push(peerIdHex);
      return null;
    },
    kdf: jsPasswordKdf,
    rng,
    nowMs: () => clock.ms,
    params: { log2N: 10, r: 8, p: 1 },
    ...overrides,
  });
  return { accounts, identity, secrets, prefs, clock, revoked, certs, wipe };
}

async function adminPhone(overrides: Partial<AccountServiceDeps> = {}) {
  const p = phone(overrides);
  expect((await p.identity.createTeam('Alpha', 'Boss')).ok).toBe(true);
  return p;
}

const RAVI: NewAccount = {
  name: 'Ravi Kumar',
  username: 'ravi.kumar',
  password: 'tiger-4821',
  field: 'mine',
  role: MemberRole.SUPERVISOR,
};

async function make(admin: { accounts: AccountService }, input: NewAccount = RAVI) {
  const res = await admin.accounts.createAccount(input);
  if (!res.ok) throw new Error(res.message);
  return res.value;
}

describe('accounts', () => {
  it('makes an account on the admin phone and logs in with it on another phone', async () => {
    const admin = await adminPhone();
    const member = phone();
    const { card, record, warning } = await make(admin);
    expect(warning).toBeNull();
    expect(admin.certs).toHaveLength(1);

    expect(await member.accounts.loginWithCard(card, 'Ravi.Kumar', 'tiger-4821')).toEqual({
      ok: true,
      value: { username: 'ravi.kumar', field: 'mine' },
    });
    const own = await member.identity.getPublicState();
    const team = await admin.identity.getPublicState();
    expect(own).toMatchObject({
      ok: true,
      value: {
        status: 'member',
        name: 'Ravi Kumar',
        role: MemberRole.SUPERVISOR,
        teamId: team.ok ? team.value.teamId : '',
        rooms: team.ok ? team.value.rooms : [],
        devicePeerId: record.peerIdHex,
      },
    });
    // The member cannot make accounts.
    expect(await member.accounts.createAccount({ ...RAVI, username: 'kumar' })).toEqual({
      ok: false,
      message: 'Only the team admin can do this.',
    });
  });

  it('keeps no password, card or key on the admin phone and logs none', async () => {
    const lines: LogEntry[] = [];
    const stop = addLogSink((e) => lines.push(e));
    const admin = await adminPhone();
    const { card } = await make(admin);
    const member = phone();
    await member.accounts.loginWithCard(card, 'ravi.kumar', 'wrong-pass');
    await member.accounts.loginWithCard(card, 'ravi.kumar', 'tiger-4821');
    stop();
    const text = JSON.stringify([...admin.prefs.values(), ...member.prefs.values(), lines]);
    expect(text).not.toContain('tiger-4821');
    expect(text).not.toContain('wrong-pass');
    expect(text).not.toContain(card.slice(20, 60));
    const kept = new TextDecoder().decode(member.secrets.map.get(LOGIN_SECRET_KEY));
    expect(kept).not.toContain('tiger');
  });

  it('changes nothing on the phone when the login fails', async () => {
    const admin = await adminPhone();
    const { card } = await make(admin);
    const member = await phone();
    const before = await member.identity.getPublicState();
    const res = await member.accounts.loginWithCard(card, 'ravi.kumar', 'tiger-4822');
    expect(res).toEqual({
      ok: false,
      message: 'The username or the password does not fit this card.',
    });
    member.clock.ms += 9 * 24 * 3600 * 1000;
    const late = await member.accounts.loginWithCard(card, 'ravi.kumar', 'tiger-4821');
    expect(late.ok ? '' : late.message).toContain('too old');
    expect(member.wipe).not.toHaveBeenCalled();
    expect(await member.identity.getPublicState()).toEqual(before);
  });

  it('never replaces the admin of a team, and replaces a member', async () => {
    const admin = await adminPhone();
    const { card } = await make(admin);
    const other = await adminPhone();
    const refused = await other.accounts.loginWithCard(card, 'ravi.kumar', 'tiger-4821');
    expect(refused.ok ? '' : refused.message).toContain('is the admin');
    expect(other.wipe).not.toHaveBeenCalled();
    expect(other.secrets.map.has(IDENTITY_STORAGE_KEYS.TEAM_ROOT_SEED)).toBe(true);

    const member = phone();
    await member.accounts.loginWithCard(card, 'ravi.kumar', 'tiger-4821');
    const second = await make(admin, { ...RAVI, username: 'mala', name: 'Mala' });
    expect((await member.accounts.loginWithCard(second.card, 'mala', 'tiger-4821')).ok).toBe(true);
    expect(await member.identity.getPublicState()).toMatchObject({ value: { name: 'Mala' } });
  });

  it('refuses a bad username, a weak password, a bad name and a username twice', async () => {
    const admin = await adminPhone();
    await admin.accounts.setOwnLogin('boss', 'lion-55-lion', null);
    await make(admin);
    for (const bad of [
      { username: 'r k' },
      { password: 'short' },
      { name: '   ' },
      { name: 'x'.repeat(33) },
      { username: 'RAVI.KUMAR' },
      { username: 'boss' },
      { role: MemberRole.ADMIN },
    ]) {
      const res = await admin.accounts.createAccount({ ...RAVI, username: 'new.one', ...bad });
      expect([bad, res.ok]).toEqual([bad, false]);
    }
    expect(await admin.accounts.accounts()).toHaveLength(1);
  });

  it('a new card ends the old login first and takes its place in the list', async () => {
    const admin = await adminPhone();
    const first = await make(admin);
    const old = first.record.peerIdHex;
    const second = await make(admin, { ...RAVI, replaces: old });
    expect(admin.revoked).toEqual([old]);
    expect(second.record.peerIdHex).not.toBe(old);
    expect(await admin.accounts.accounts()).toEqual([second.record]);
  });

  it('makes no card when the old login cannot be ended', async () => {
    const admin = await adminPhone({ revoke: async () => 'disk full' });
    const first = await make(admin);
    const res = await admin.accounts.createAccount({
      ...RAVI,
      replaces: first.record.peerIdHex,
    });
    expect(res).toEqual({ ok: false, message: 'disk full' });
    expect(await admin.accounts.accounts()).toEqual([first.record]);
  });

  it('notes the first use of an account, removes accounts and forgets another team', async () => {
    const admin = await adminPhone();
    const { record } = await make(admin);
    expect(await admin.accounts.markSeen(new Set(['ff'.repeat(32)]))).toBe(false);
    expect(await admin.accounts.markSeen(new Set([record.peerIdHex]))).toBe(true);
    expect(await admin.accounts.markSeen(new Set([record.peerIdHex]))).toBe(false);
    expect((await admin.accounts.accounts())[0].seenAt).toBe(START_MS / 1000);
    expect(await admin.accounts.removeAccount(record.peerIdHex)).toBeNull();
    expect(await admin.accounts.accounts()).toEqual([]);

    await make(admin);
    await admin.identity.wipe();
    await admin.identity.createTeam('Beta', 'Boss');
    expect(await admin.accounts.accounts()).toEqual([]);
    admin.prefs.set(ACCOUNTS_KEY, '{broken');
    expect(await admin.accounts.accounts()).toEqual([]);
  });
});

describe('own login', () => {
  it('opens a locked phone only with the right password', async () => {
    const p = await adminPhone();
    expect(await p.accounts.ownLogin()).toBeNull();
    await p.accounts.setOwnLogin('Boss', 'lion-55-lion', 'mine');
    p.prefs.set(LOGIN_LOCKED_KEY, '1');
    expect((await p.accounts.unlock('boss', 'lion-55-lioN')).ok).toBe(false);
    expect((await p.accounts.unlock('bossy', 'lion-55-lion')).ok).toBe(false);
    expect(p.prefs.has(LOGIN_LOCKED_KEY)).toBe(true);
    expect(await p.accounts.unlock(' BOSS ', 'lion-55-lion')).toEqual({
      ok: true,
      value: { username: 'boss', field: 'mine' },
    });
    expect(p.prefs.has(LOGIN_LOCKED_KEY)).toBe(false);
  });

  it('waits 30 seconds after five wrong passwords', async () => {
    const p = await adminPhone();
    await p.accounts.setOwnLogin('boss', 'lion-55-lion', null);
    for (let i = 0; i < 5; i += 1) await p.accounts.unlock('boss', `wrong-${i}-abc`);
    const blocked = await p.accounts.unlock('boss', 'lion-55-lion');
    expect(blocked.ok ? '' : blocked.message).toBe('Too many wrong tries. Wait 30 seconds.');
    p.clock.ms += 30_000;
    expect((await p.accounts.unlock('boss', 'lion-55-lion')).ok).toBe(true);
  });

  it('lets people in when the stored check is damaged', async () => {
    const p = await adminPhone();
    p.secrets.map.set(LOGIN_SECRET_KEY, new Uint8Array([1, 2, 3]));
    p.prefs.set(LOGIN_LOCKED_KEY, '1');
    expect((await p.accounts.unlock('boss', 'anything')).ok).toBe(true);
    expect(p.prefs.has(LOGIN_LOCKED_KEY)).toBe(false);
  });

  it('changes the password with the old one only', async () => {
    const p = await adminPhone();
    await p.accounts.setOwnLogin('boss', 'lion-55-lion', 'mine');
    expect(await p.accounts.changePassword('lion-55-xxxx', 'bear-66-bear')).toEqual({
      ok: false,
      message: 'The current password is wrong.',
    });
    expect((await p.accounts.changePassword('lion-55-lion', 'bear-66-bear')).ok).toBe(true);
    expect((await p.accounts.unlock('boss', 'lion-55-lion')).ok).toBe(false);
    expect((await p.accounts.unlock('boss', 'bear-66-bear')).ok).toBe(true);
  });
});
