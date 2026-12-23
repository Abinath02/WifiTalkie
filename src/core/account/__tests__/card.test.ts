import { base64UrlDecode, base64UrlEncode, type RandomSource } from '../../crypto';
import {
  LOGIN_CARD_PREFIX,
  jsPasswordKdf,
  openLoginCard,
  sealLoginCard,
  type LoginAccount,
  type PasswordKdf,
} from '../index';

let counter = 0;
const rng: RandomSource = {
  bytes: (n) => Uint8Array.from({ length: n }, () => (counter = (counter * 31 + 7) & 0xff)),
};
const FAST = { log2N: 10, r: 8, p: 1 };
const NOW = 1_790_000_000;

const account = (): LoginAccount => ({
  username: 'ravi.k',
  field: 'mining',
  createdAt: NOW,
  expiresAt: NOW + 7 * 24 * 3600,
  keys: {
    signSeed: new Uint8Array(32).fill(1),
    agreeSeed: new Uint8Array(32).fill(2),
    inviteBytes: new Uint8Array(70).fill(3),
    welcomeBytes: new Uint8Array(600).fill(4),
  },
});

const seal = (a = account(), password = 'tiger-4821') =>
  sealLoginCard(a, password, rng, jsPasswordKdf, FAST);
const open = (card: string, user = 'ravi.k', password = 'tiger-4821', now = NOW) =>
  openLoginCard(card, user, password, now, jsPasswordKdf);

function edit(card: string, change: (bytes: Uint8Array) => Uint8Array | void): string {
  const bytes = base64UrlDecode(card.slice(LOGIN_CARD_PREFIX.length))!;
  return LOGIN_CARD_PREFIX + base64UrlEncode(change(bytes) ?? bytes);
}

describe('login card', () => {
  it('opens with the username and the password', async () => {
    expect(await open(await seal())).toEqual({ ok: true, account: account() });
  });

  it('takes the username in any case and spaces around the card', async () => {
    expect((await open(`  ${await seal()}\n`, ' Ravi.K ')).ok).toBe(true);
  });

  it('does not open with a wrong password or username', async () => {
    const card = await seal();
    const wrong = { ok: false, reason: 'WRONG_LOGIN' };
    expect(await open(card, 'ravi.k', 'tiger-4822')).toEqual(wrong);
    expect(await open(card, 'ravi.x')).toEqual(wrong);
    expect(await open(card, 'not a name')).toEqual(wrong);
  });

  it('shows nothing of the account in the card', async () => {
    const raw = String.fromCharCode(...base64UrlDecode((await seal()).slice(7))!);
    expect(raw).not.toContain('ravi');
    expect(raw).not.toContain('mining');
    expect(raw).not.toContain('\u0001'.repeat(8));
  });

  it('refuses changed bytes anywhere', async () => {
    const card = await seal();
    const size = base64UrlDecode(card.slice(7))!.byteLength;
    for (const at of [8, 20, 30, 36, 100, size - 1]) {
      const res = await open(
        edit(card, (b) => {
          b[at] ^= 1;
        })
      );
      expect(res).toEqual({ ok: false, reason: 'WRONG_LOGIN' });
    }
  });

  it('refuses parameters out of range without running the slow hash', async () => {
    const kdf: PasswordKdf = jest.fn(jsPasswordKdf);
    const card = await seal();
    for (const [at, value] of [
      [4, 9],
      [4, 17],
      [4, 255],
      [5, 1],
      [6, 2],
    ]) {
      const changed = edit(card, (b) => {
        b[at] = value;
      });
      expect(await openLoginCard(changed, 'ravi.k', 'tiger-4821', NOW, kdf)).toEqual({
        ok: false,
        reason: 'UNSUPPORTED',
      });
    }
    expect(kdf).not.toHaveBeenCalled();
  });

  it('refuses other texts', async () => {
    const card = await seal();
    for (const text of [
      '',
      'WTINV1:abc',
      LOGIN_CARD_PREFIX,
      `${LOGIN_CARD_PREFIX}???`,
      edit(card, (b) => b.slice(0, 40)),
      edit(card, (b) => {
        b[0] = 0;
      }),
      LOGIN_CARD_PREFIX + 'A'.repeat(100_000),
    ]) {
      expect(await open(text)).toEqual({ ok: false, reason: 'NOT_A_CARD' });
    }
  });

  it('ends after its time, with half a day for wrong clocks', async () => {
    const card = await seal();
    const end = NOW + 7 * 24 * 3600;
    expect((await open(card, 'ravi.k', 'tiger-4821', end + 11 * 3600)).ok).toBe(true);
    expect(await open(card, 'ravi.k', 'tiger-4821', end + 13 * 3600)).toEqual({
      ok: false,
      reason: 'EXPIRED',
    });
  });

  it('says so when the slow hash fails', async () => {
    const broken: PasswordKdf = () => Promise.reject(new Error('no memory'));
    expect(await openLoginCard(await seal(), 'ravi.k', 'tiger-4821', NOW, broken)).toEqual({
      ok: false,
      reason: 'WRONG_LOGIN',
    });
  });
});
