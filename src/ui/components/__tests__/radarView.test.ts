import { blipPosition, radarBlips, radarSummary } from '../radarView';

const member = (peerIdHex: string, name: string, isSelf = false) => ({
  peerIdHex,
  shortIdHex: peerIdHex.slice(0, 16),
  name,
  isSelf,
});

describe('radarBlips', () => {
  const members = [
    member('aa00000000000000aaaa', 'Me', true),
    member('cc00000000000000cccc', 'Charlie'),
    member('bb00000000000000bbbb', 'Bravo'),
    member('dd00000000000000dddd', 'Delta'),
  ];

  it('places teammates on rings by reachability, skipping self', () => {
    const blips = radarBlips({
      members,
      peers: [
        { peerIdHex: 'BB00000000000000BBBB', authenticated: true, linkOpen: true },
        { peerIdHex: 'cc00000000000000cccc', authenticated: false },
      ],
      floors: [],
      sosPeerIds: new Set(),
    });
    expect(blips.map((b) => [b.name, b.ring])).toEqual([
      ['Bravo', 0],
      ['Charlie', 1],
      ['Delta', 2],
    ]);
    expect(radarSummary(blips)).toBe('1 of 3 teammates linked');
  });

  it('treats an authenticated peer whose link closed as seen', () => {
    const [b] = radarBlips({
      members: [member('bb00000000000000bbbb', 'Bravo')],
      peers: [{ peerIdHex: 'bb00000000000000bbbb', authenticated: true, linkOpen: false }],
      floors: [],
      sosPeerIds: new Set(),
    });
    expect(b.ring).toBe(1);
  });

  it('spreads angles evenly in a stable order', () => {
    const blips = radarBlips({ members, peers: [], floors: [], sosPeerIds: new Set() });
    expect(blips.map((b) => b.angleDeg)).toEqual([35, 155, 275]);
  });

  it('marks the talker and SOS', () => {
    const blips = radarBlips({
      members,
      peers: [],
      floors: [{ status: 'RECEIVING', holderShortIdHex: 'DD00000000000000' }],
      sosPeerIds: new Set(['bb00000000000000bbbb']),
    });
    const byName = Object.fromEntries(blips.map((b) => [b.name, b]));
    expect(byName.Delta.talking).toBe(true);
    expect(byName.Bravo.sos).toBe(true);
    expect(byName.Charlie.talking || byName.Charlie.sos).toBe(false);
  });

  it('ignores a floor we hold ourselves', () => {
    const blips = radarBlips({
      members,
      peers: [],
      floors: [{ status: 'TALKING', holderShortIdHex: 'dd00000000000000' }],
      sosPeerIds: new Set(),
    });
    expect(blips.some((b) => b.talking)).toBe(false);
  });

  it('handles no teammates', () => {
    expect(
      radarBlips({ members: [members[0]], peers: [], floors: [], sosPeerIds: new Set() })
    ).toEqual([]);
    expect(radarSummary([])).toBe('No teammates yet');
  });
});

describe('blipPosition', () => {
  it('maps angle 0 to straight up and 90 to the right', () => {
    const up = blipPosition({ ring: 2, angleDeg: 0 }, 200);
    expect(up.x).toBeCloseTo(100);
    expect(up.y).toBeCloseTo(10);
    const right = blipPosition({ ring: 0, angleDeg: 90 }, 200);
    expect(right.x).toBeCloseTo(136);
    expect(right.y).toBeCloseTo(100);
  });
});
