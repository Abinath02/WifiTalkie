import { indexByShortId } from '../useMembersStore';

jest.mock('../../services/chat', () => ({ chatService: {} }));

describe('indexByShortId', () => {
  it('keys members by lowercase short id', () => {
    const index = indexByShortId([
      { peerIdHex: 'aa', shortIdHex: 'ABCDEF0011223344', name: 'Ravi', role: 1, isSelf: false },
      { peerIdHex: 'bb', shortIdHex: '5d795f2811223344', name: 'Mala', role: 2, isSelf: true },
    ]);
    expect(Object.keys(index).sort()).toEqual(['5d795f2811223344', 'abcdef0011223344']);
    expect(index.abcdef0011223344.name).toBe('Ravi');
  });
});
