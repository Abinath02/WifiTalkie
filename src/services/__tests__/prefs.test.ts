import { openNodeSqlDatabase } from '../../data/testing/nodeSqliteAdapter';
import { PrefsStore } from '../prefs';

jest.mock('../expoSql', () => ({ openExpoSqlDatabase: jest.fn() }));

describe('PrefsStore (ADR-061)', () => {
  it('stores, replaces and deletes; two first calls open the file once', async () => {
    let opened = 0;
    const p = new PrefsStore(async () => {
      opened += 1;
      return openNodeSqlDatabase(':memory:');
    });
    expect(await Promise.all([p.get('a'), p.get('b')])).toEqual([null, null]);
    expect(await p.set('a', '1')).toBe(true);
    expect(await p.set('a', '2')).toBe(true);
    expect(await p.get('a')).toBe('2');
    expect(await p.set('a', null)).toBe(true);
    expect(await p.get('a')).toBeNull();
    expect(opened).toBe(1);
  });

  it('reports a failed write, throws on a failed read, and tries again later', async () => {
    let fail = true;
    const p = new PrefsStore(async () => {
      if (fail) throw new Error('disk full');
      return openNodeSqlDatabase(':memory:');
    });
    expect(await p.set('a', '1')).toBe(false);
    await expect(p.get('a')).rejects.toThrow('disk full');
    fail = false;
    expect(await p.set('a', '1')).toBe(true);
    expect(await p.get('a')).toBe('1');
  });
});
