import type { RandomSource } from '../../crypto';
import {
  checkPassword,
  generatePassword,
  jsPasswordKdf,
  makePasswordCheck,
  normalizeUsername,
  passwordProblem,
  suggestUsername,
} from '../index';

const FAST = { log2N: 10, r: 8, p: 1 };
const rng: RandomSource = { bytes: (n) => Uint8Array.from({ length: n }, (_, i) => i * 7 + 3) };

describe('usernames', () => {
  it('allows 3 to 20 simple characters and lowers capitals', () => {
    expect(normalizeUsername(' Ravi.K_2 ')).toBe('ravi.k_2');
    expect(normalizeUsername('a'.repeat(20))).toBe('a'.repeat(20));
    for (const bad of ['ab', 'a'.repeat(21), '.ravi', 'ravi k', 'ரவி', 'ravi@x', '']) {
      expect(normalizeUsername(bad)).toBeNull();
    }
  });

  it('suggests a free one that is always valid', () => {
    expect(suggestUsername('Ravi Kumar', new Set())).toBe('ravi.kumar');
    expect(suggestUsername('Ravi Kumar', new Set(['ravi.kumar', 'ravi.kumar2']))).toBe(
      'ravi.kumar3'
    );
    expect(suggestUsername('José', new Set())).toBe('jose');
    for (const name of ['', 'X', 'ரவி', '--', 'A very long name with many many words']) {
      const user = suggestUsername(name, new Set());
      expect(normalizeUsername(user)).toBe(user);
    }
  });
});

describe('passwords', () => {
  it('refuses weak ones', () => {
    expect(passwordProblem('short1')).toContain('at least 8');
    expect(passwordProblem('aaaaaaaaaa')).toContain('different');
    expect(passwordProblem('ravi.k-2026', 'ravi.k')).toContain('username');
    expect(passwordProblem('x'.repeat(30) + 'abcdefgh'.repeat(5))).toContain('at most');
    expect(passwordProblem('புலி-4821')).toBeNull();
    expect(passwordProblem(generatePassword(rng), 'ravi.k')).toBeNull();
  });

  it('generates three groups of four without look-alike letters', () => {
    expect(generatePassword(rng)).toMatch(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){2}$/);
  });

  it('checks a stored password', async () => {
    const check = await makePasswordCheck('tiger-4821', 'ravi', rng, jsPasswordKdf, FAST);
    expect(await checkPassword(check, 'tiger-4821', 'ravi', jsPasswordKdf)).toBe(true);
    expect(await checkPassword(check, 'tiger-4822', 'ravi', jsPasswordKdf)).toBe(false);
    expect(await checkPassword(check, 'tiger-4821', 'kumar', jsPasswordKdf)).toBe(false);
  });

  it('treats the same letters from another keyboard as equal', async () => {
    const check = await makePasswordCheck('caf\u00e9-4821', 'ravi', rng, jsPasswordKdf, FAST);
    expect(await checkPassword(check, 'cafe\u0301-4821', 'ravi', jsPasswordKdf)).toBe(true);
  });
});
