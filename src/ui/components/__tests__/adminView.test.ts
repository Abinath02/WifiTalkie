import type { AccountRecord } from '../../../services/accounts';
import type { EnginePeerSnapshot } from '../../../services/engine';
import { cardMessage, cardTimeLeft, deriveAdminView, findCard } from '../adminView';

const NOW = 1_790_000_000;
const DAY = 24 * 3600;
const id = (c: string) => c.repeat(64);

const account = (c: string, over: Partial<AccountRecord> = {}): AccountRecord => ({
  peerIdHex: id(c),
  username: `user.${c}`,
  name: `Name ${c}`,
  field: 'mine',
  role: 0,
  createdAt: NOW - DAY,
  expiresAt: NOW + 6 * DAY,
  seenAt: null,
  ...over,
});
const member = (c: string, isSelf = false) => ({
  peerIdHex: id(c),
  shortIdHex: c.repeat(16),
  name: `Name ${c}`,
  role: 1 as const,
  isSelf,
});
const peer = (c: string, linkOpen: boolean) =>
  ({ peerIdHex: id(c), linkOpen, authenticated: true }) as EnginePeerSnapshot;

const derive = (over: Partial<Parameters<typeof deriveAdminView>[0]> = {}) =>
  deriveAdminView({
    accounts: [
      account('a'),
      account('b', { seenAt: NOW }),
      account('c', { expiresAt: NOW - 1 }),
      account('d', { seenAt: NOW }),
    ],
    members: [member('e', true), member('a'), member('b'), member('f')],
    peers: [peer('b', true), peer('d', false)],
    engineRunning: true,
    needHelp: 2,
    nowSec: NOW,
    ...over,
  });

describe('admin dashboard', () => {
  it('lists accounts and other members once, without the admin', () => {
    const rows = derive().rows.map((r) => [r.name, r.username, r.status, r.statusText]);
    expect(rows).toEqual([
      ['Name a', 'user.a', 'waiting', 'Card not used, 6 days left'],
      ['Name c', 'user.c', 'expired', 'Card too old'],
      ['Name b', 'user.b', 'online', 'Online'],
      ['Name d', 'user.d', 'active', 'In use'],
      ['Name f', null, 'active', 'In use'],
    ]);
    expect(derive().rows[4].detail).toBe('Joined with codes · supervisor');
  });

  it('counts for the tiles', () => {
    expect(derive().tiles.map((t) => [t.id, t.value, t.alert])).toEqual([
      ['people', 5, false],
      ['online', 1, false],
      ['unused', 2, true],
      ['help', 2, true],
    ]);
    expect(derive({ engineRunning: false }).tiles[1].value).toBe(0);
  });

  it('tells how long a card still works', () => {
    expect(cardTimeLeft(NOW + 60, NOW)).toBe('1 hour');
    expect(cardTimeLeft(NOW + DAY, NOW)).toBe('24 hours');
    expect(cardTimeLeft(NOW + 7 * DAY, NOW)).toBe('7 days');
  });

  it('finds the card in the shared message', () => {
    const card = 'WTACC1:V1RBMQ-_x';
    expect(findCard(cardMessage('Alpha', 'ravi', card))).toBe(card);
    expect(findCard(` ${card} `)).toBe(card);
    expect(findCard('WTINV1:abc')).toBe('WTINV1:abc');
  });
});
