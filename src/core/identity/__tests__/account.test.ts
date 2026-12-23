import type { RandomSource } from '../../crypto';
import { IdentityService, MemberRole, type AccountKeys, type SecretStore } from '../index';

let state = 5;
const rng: RandomSource = {
  bytes: (n) =>
    Uint8Array.from({ length: n }, () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 16) & 0xff;
    }),
};

function phone() {
  const map = new Map<string, Uint8Array>();
  const store: SecretStore = {
    get: async (key) => map.get(key)?.slice() ?? null,
    set: async (key, value) => void map.set(key, value.slice()),
    delete: async (key) => void map.delete(key),
  };
  return {
    map,
    service: new IdentityService({ store, rng, clock: { nowSec: () => 1_790_000_000 } }),
  };
}

async function made(
  name = 'Ravi'
): Promise<{ admin: ReturnType<typeof phone>; keys: AccountKeys }> {
  const admin = phone();
  await admin.service.createTeam('Alpha', 'Boss');
  const res = await admin.service.createMemberAccount(name, MemberRole.MEMBER);
  if (!res.ok) throw new Error(res.error.message);
  return { admin, keys: res.value.keys };
}

describe('member accounts', () => {
  it('stores nothing on the admin phone', async () => {
    const admin = phone();
    await admin.service.createTeam('Alpha', 'Boss');
    const before = [...admin.map.entries()].map(([k, v]) => [k, [...v]]);
    await admin.service.createMemberAccount('Ravi', MemberRole.MEMBER);
    expect([...admin.map.entries()].map(([k, v]) => [k, [...v]])).toEqual(before);
  });

  it('needs the team root key and a role below admin', async () => {
    const { keys, admin } = await made();
    const member = phone();
    expect((await member.service.acceptAccount(keys)).ok).toBe(true);
    expect(await member.service.createMemberAccount('X', MemberRole.MEMBER)).toMatchObject({
      ok: false,
      error: { code: 'NOT_ADMIN' },
    });
    expect(await admin.service.createMemberAccount('X', MemberRole.ADMIN)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ROLE' },
    });
    expect(await admin.service.createMemberAccount('', MemberRole.MEMBER)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_NAME' },
    });
  });

  it('refuses a phone that is in a team already', async () => {
    const { keys, admin } = await made();
    expect(await admin.service.acceptAccount(keys)).toMatchObject({
      ok: false,
      error: { code: 'ALREADY_IN_TEAM' },
    });
  });

  it('refuses keys, teams and certificates that do not belong together', async () => {
    const a = (await made()).keys;
    const b = (await made('Mala')).keys;
    const mixes: AccountKeys[] = [
      { ...a, signSeed: b.signSeed },
      { ...a, agreeSeed: b.agreeSeed },
      { ...a, inviteBytes: b.inviteBytes },
      { ...a, welcomeBytes: b.welcomeBytes },
      { ...a, inviteBytes: new Uint8Array(3) },
      { ...a, welcomeBytes: a.welcomeBytes.slice(0, -1) },
    ];
    for (const keys of mixes) {
      const p = phone();
      expect(p.service.checkAccount(keys).ok).toBe(false);
      expect((await p.service.acceptAccount(keys)).ok).toBe(false);
      expect(p.map.size).toBe(0);
    }
    expect(phone().service.checkAccount(a)).toEqual({ ok: true, value: true });
  });
});
