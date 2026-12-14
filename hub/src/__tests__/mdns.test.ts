import { decodeDnsMessage, DnsType, encodeDnsMessage, type DnsRecord } from '../net/dnsPacket';
import { computeTeamTagHex, decodeDiscoveryTxt, encodeDiscoveryTxt } from '../net/discovery';
import { MdnsService } from '../net/mdns';
import { FakeMdnsBus } from '../testing/fakeMdnsBus';

const PEER_A = 'a'.repeat(64);
const PEER_B = '0b'.repeat(32);
const TEAM = '11'.repeat(32);

describe('dns packet codec', () => {
  it('round-trips PTR, SRV, TXT and A records', () => {
    const answers: DnsRecord[] = [
      {
        name: '_wifitalkie._tcp.local',
        type: DnsType.PTR,
        ttl: 4500,
        flush: false,
        data: 'wt-hub-abc123._wifitalkie._tcp.local',
      },
      {
        name: 'wt-hub-abc123._wifitalkie._tcp.local',
        type: DnsType.SRV,
        ttl: 120,
        flush: true,
        data: { priority: 0, weight: 0, port: 50015, target: 'wt-hub-abc123.local' },
      },
      {
        name: 'wt-hub-abc123._wifitalkie._tcp.local',
        type: DnsType.TXT,
        ttl: 4500,
        flush: true,
        data: encodeDiscoveryTxt({
          peerIdHex: PEER_A,
          udpPort: 50005,
          tcpPort: 50015,
          teamTagHex: computeTeamTagHex(TEAM),
        }),
      },
      { name: 'wt-hub-abc123.local', type: DnsType.A, ttl: 120, flush: true, data: '172.20.10.2' },
    ];
    const bytes = encodeDnsMessage({
      id: 7,
      response: true,
      questions: [],
      answers,
      additionals: [],
    });
    const msg = decodeDnsMessage(bytes)!;
    expect(msg.response).toBe(true);
    expect(msg.answers.map((a) => a.type)).toEqual([
      DnsType.PTR,
      DnsType.SRV,
      DnsType.TXT,
      DnsType.A,
    ]);
    expect(msg.answers[0].data).toBe('wt-hub-abc123._wifitalkie._tcp.local');
    expect(msg.answers[1].data).toEqual({
      priority: 0,
      weight: 0,
      port: 50015,
      target: 'wt-hub-abc123.local',
    });
    expect(msg.answers[1].flush).toBe(true);
    expect(msg.answers[3].data).toBe('172.20.10.2');
    const rec = decodeDiscoveryTxt(msg.answers[2].data as Map<string, Uint8Array | null>);
    expect(rec).toEqual({
      peerIdHex: PEER_A,
      udpPort: 50005,
      tcpPort: 50015,
      teamTagHex: computeTeamTagHex(TEAM),
    });
  });

  it('follows name compression pointers and rejects pointer loops', () => {
    // First answer spells "x.local" at offset 12; a second answer names itself by pointer to it.
    const first = encodeDnsMessage({
      id: 0,
      response: true,
      questions: [],
      answers: [{ name: 'x.local', type: DnsType.A, ttl: 120, flush: false, data: '1.2.3.4' }],
      additionals: [],
    });
    const two = Uint8Array.from([...first, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 120, 0, 4, 5, 6, 7, 8]);
    two[7] = 2; // ANCOUNT = 2
    const msg = decodeDnsMessage(two)!;
    expect(msg.answers.map((a) => [a.name, a.data])).toEqual([
      ['x.local', '1.2.3.4'],
      ['x.local', '5.6.7.8'],
    ]);
    const header = [0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0];
    const loop = Uint8Array.from([...header, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 1, 2, 3, 4]);
    expect(decodeDnsMessage(loop)).toBeNull();
    expect(decodeDnsMessage(Uint8Array.from([1, 2, 3]))).toBeNull();
  });

  it('applies the Android discovery TXT rules', () => {
    const good = encodeDiscoveryTxt({
      peerIdHex: PEER_A,
      udpPort: 1,
      tcpPort: 65535,
      teamTagHex: '0123456789abcdef',
    });
    expect(decodeDiscoveryTxt(good)).not.toBeNull();
    const extra = new Map(good);
    extra.set('x', Uint8Array.of(0x31));
    expect(decodeDiscoveryTxt(extra)).toBeNull();
    const badPort = new Map(good);
    badPort.set('udp', Buffer.from('080'));
    expect(decodeDiscoveryTxt(badPort)).toBeNull();
    const upper = new Map(good);
    upper.set('pid', Buffer.from(PEER_A.toUpperCase()));
    expect(decodeDiscoveryTxt(upper)).toBeNull();
  });

  it('team tag is SHA-256("WT1/disc" || teamId)[0..7]', () => {
    expect(computeTeamTagHex(TEAM)).toMatch(/^[0-9a-f]{16}$/);
    expect(computeTeamTagHex(TEAM)).not.toBe(computeTeamTagHex('22'.repeat(32)));
  });
});

describe('mdns service', () => {
  it('a browser resolves an advertised hub, and a goodbye removes it', () => {
    let now = 1_000_000;
    const bus = new FakeMdnsBus();
    const hub = new MdnsService({ transport: bus.transport('10.0.0.2'), nowMs: () => now });
    const phone = new MdnsService({ transport: bus.transport('10.0.0.5'), nowMs: () => now });
    const seen: string[][] = [];
    phone.onPeers((p) =>
      seen.push(p.map((x) => `${x.record.peerIdHex.slice(0, 4)}@${x.ip}:${x.record.tcpPort}`))
    );

    hub.advertise({
      instance: 'wt-hub-abc123',
      host: 'wt-hub-abc123',
      ip: '10.0.0.2',
      port: 50015,
      txt: encodeDiscoveryTxt({
        peerIdHex: PEER_A,
        udpPort: 50005,
        tcpPort: 50015,
        teamTagHex: computeTeamTagHex(TEAM),
      }),
    });
    expect(seen.at(-1)).toEqual(['aaaa@10.0.0.2:50015']);

    // A phone that answers a browse query is resolved too (and never lists itself).
    phone.advertise({
      instance: 'wt-0b0b0b',
      host: 'android-1',
      ip: '10.0.0.5',
      port: 40000,
      txt: encodeDiscoveryTxt({
        peerIdHex: PEER_B,
        udpPort: 40001,
        tcpPort: 40000,
        teamTagHex: computeTeamTagHex(TEAM),
      }),
    });
    expect(hub.peers().map((p) => p.record.peerIdHex)).toEqual([PEER_B]);
    expect(phone.peers().map((p) => p.record.peerIdHex)).toEqual([PEER_A]);

    hub.unadvertise();
    now += 1_500;
    expect(phone.peers()).toEqual([]);
    hub.stop();
    phone.stop();
  });
});
