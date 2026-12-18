import type { PublicMember } from '../../../services/chat';
import type { EnginePeerSnapshot } from '../../../services/engine';
import { deriveMembersView } from '../membersView';

const member = (over: Partial<PublicMember>): PublicMember => ({
  peerIdHex: 'aa',
  shortIdHex: 'aaaaaaaa00000000',
  name: 'Anon',
  role: 0,
  isSelf: false,
  ...over,
});

const peer = (over: Partial<EnginePeerSnapshot>): EnginePeerSnapshot => ({
  peerIdHex: 'bb',
  shortIdHex: 'bbbbbbbb00000000',
  ip: '172.20.10.6',
  udpPort: 1,
  tcpPort: 2,
  authenticated: false,
  nsdPresent: true,
  linkOpen: false,
  shortIdCollision: false,
  lastSeenMs: 0,
  ...over,
});

const self = member({
  peerIdHex: 'AA',
  shortIdHex: '02d1a09200000000',
  name: 'Cmdr-1',
  role: 2,
  isSelf: true,
});
const ravi = member({ peerIdHex: 'BB', shortIdHex: '5d795f2800000000', name: 'Ravi' });
const mala = member({ peerIdHex: 'CC', shortIdHex: 'cccccccc00000000', name: 'Mala', role: 1 });

describe('deriveMembersView', () => {
  it('offers Remove only to the admin viewer, never on its own row', () => {
    const asAdmin = deriveMembersView({
      members: [ravi, self, mala],
      peers: [],
      floors: [],
      engineRunning: true,
      viewerIsAdmin: true,
    });
    expect(asAdmin.rows.map((r) => [r.name, r.canRemove])).toEqual([
      ['Cmdr-1', false],
      ['Mala', true],
      ['Ravi', true],
    ]);
    expect(asAdmin.rows[2].peerIdHex).toBe('BB');
    const asMember = deriveMembersView({
      members: [ravi, self],
      peers: [],
      floors: [],
      engineRunning: true,
    });
    expect(asMember.rows.some((r) => r.canRemove)).toBe(false);
  });
  it('marks everyone offline while the engine is stopped', () => {
    const v = deriveMembersView({
      members: [ravi, self],
      peers: [peer({ peerIdHex: 'bb', linkOpen: true })],
      floors: [],
      engineRunning: false,
    });
    expect(v.rows.map((r) => [r.name, r.presence])).toEqual([
      ['Cmdr-1', 'offline'],
      ['Ravi', 'offline'],
    ]);
    expect(v.rows[0].statusText).toBe('You · Offline');
    expect(v.onlineCount).toBe(0);
    expect(v.unknownNearby).toBe(0);
  });

  it('maps peers to online / nearby / offline by peer id (case-insensitive)', () => {
    const v = deriveMembersView({
      members: [mala, ravi, self],
      peers: [peer({ peerIdHex: 'bb', linkOpen: true }), peer({ peerIdHex: 'cc' })],
      floors: [],
      engineRunning: true,
    });
    expect(v.rows.map((r) => [r.name, r.presence, r.statusText])).toEqual([
      ['Cmdr-1', 'online', 'You · Online'],
      ['Ravi', 'online', 'Online'],
      ['Mala', 'nearby', 'Nearby'],
    ]);
    expect(v.onlineCount).toBe(1);
    expect(v.rows[0].roleText).toBe('admin');
  });

  it('shows members reached through the hub bridge as online with the bridge text (ADR-052)', () => {
    const v = deriveMembersView({
      members: [mala, ravi, self],
      peers: [peer({ peerIdHex: 'bb', linkOpen: true })],
      floors: [],
      engineRunning: true,
      bridged: new Map([
        ['cc', 'Online via bridge'],
        ['bb', 'Online via bridge'], // a direct link wins over the bridge text
      ]),
    });
    expect(v.rows.map((r) => [r.name, r.presence, r.statusText])).toEqual([
      ['Cmdr-1', 'online', 'You · Online'],
      ['Mala', 'online', 'Online via bridge'],
      ['Ravi', 'online', 'Online'],
    ]);
    expect(v.onlineCount).toBe(2);
    const stopped = deriveMembersView({
      members: [mala],
      peers: [],
      floors: [],
      engineRunning: false,
      bridged: new Map([['cc', 'Online via bridge']]),
    });
    expect(stopped.rows[0].presence).toBe('offline');
  });

  it('shows the floor holder as talking and sorts them first after self', () => {
    const v = deriveMembersView({
      members: [mala, ravi, self],
      peers: [peer({ peerIdHex: 'bb', linkOpen: true }), peer({ peerIdHex: 'cc', linkOpen: true })],
      floors: [
        { roomId: 1, status: 'RECEIVING', holderShortIdHex: 'CCCCCCCC00000000', priority: 1 },
      ],
      engineRunning: true,
    });
    expect(v.rows.map((r) => [r.name, r.presence])).toEqual([
      ['Cmdr-1', 'online'],
      ['Mala', 'talking'],
      ['Ravi', 'online'],
    ]);
    expect(v.onlineCount).toBe(2);
  });

  it('shows self as talking while holding the floor', () => {
    const v = deriveMembersView({
      members: [self],
      peers: [],
      floors: [{ roomId: 1, status: 'TALKING', holderShortIdHex: '02d1a09200000000', priority: 2 }],
      engineRunning: true,
    });
    expect(v.rows[0]).toMatchObject({ presence: 'talking', statusText: 'Talking' });
  });

  it('treats a closed link as nearby even if the peer was authenticated', () => {
    const v = deriveMembersView({
      members: [ravi],
      peers: [peer({ peerIdHex: 'bb', authenticated: true, linkOpen: false })],
      floors: [],
      engineRunning: true,
    });
    expect(v.rows[0].presence).toBe('nearby');
  });

  it('treats a peer with no link and no NSD service as offline', () => {
    const v = deriveMembersView({
      members: [ravi],
      peers: [peer({ peerIdHex: 'bb', authenticated: true, linkOpen: false, nsdPresent: false })],
      floors: [],
      engineRunning: true,
    });
    expect(v.rows[0].presence).toBe('offline');
  });

  it('counts discovered devices that are not in the roster', () => {
    const v = deriveMembersView({
      members: [self],
      peers: [peer({ peerIdHex: 'dd' })],
      floors: [],
      engineRunning: true,
    });
    expect(v.unknownNearby).toBe(1);
  });

  it('falls back to the short id for a blank name', () => {
    const v = deriveMembersView({
      members: [member({ name: '  ', shortIdHex: 'abcdef1200000000' })],
      peers: [],
      floors: [],
      engineRunning: false,
    });
    expect(v.rows[0]).toMatchObject({ name: 'abcdef12', initial: 'A' });
  });
});
