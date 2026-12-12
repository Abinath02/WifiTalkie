import { encodeGeoMessage } from '../../core/geo';
import { GEO_STALE_MS, GeoShareService, type GeoTransport } from '../geoShare';
import { LinkChannel, type LinkChannelListener, type LinkLifecycleEvent } from '../link';

function fakeTransport() {
  const sent: { linkId: string; channel: number; body: Uint8Array }[] = [];
  let channelListener: LinkChannelListener | null = null;
  let lifecycle: ((e: LinkLifecycleEvent) => void) | null = null;
  const links = [{ linkId: 'L1', peerIdHex: 'aa'.repeat(32) }];
  const t: GeoTransport = {
    subscribeChannel: (ch, l) => {
      expect(ch).toBe(LinkChannel.GEO);
      channelListener = l;
      return () => (channelListener = null);
    },
    subscribeLifecycle: (l) => {
      lifecycle = l;
      return () => (lifecycle = null);
    },
    sendChannelMessage: (linkId, channel, body) => {
      sent.push({ linkId, channel, body });
      return Promise.resolve({ ok: true });
    },
    getEstablishedLinks: () => links,
  };
  return {
    t,
    sent,
    links,
    deliver: (body: Uint8Array, peer: string | null) => channelListener?.('L1', body, peer),
    establish: (linkId: string) =>
      lifecycle?.({ type: 'established', linkId, peerIdHex: 'bb'.repeat(32), role: 'initiator' }),
  };
}

function setup() {
  const f = fakeTransport();
  let now = 1_000_000;
  let tick: (() => void) | null = null;
  const svc = new GeoShareService({
    link: f.t,
    nowMs: () => now,
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => (tick = null),
  });
  svc.start();
  return {
    f,
    svc,
    advance: (ms: number) => (now += ms),
    tick: () => tick?.(),
  };
}

const POS = { lat: 9.66, lon: 80.01, accuracyM: 8, atSec: 1_797_000_000 };

describe('GeoShareService', () => {
  it('sends nothing unless sharing is on', () => {
    const { f, svc, tick } = setup();
    svc.updateOwn(POS);
    tick();
    expect(f.sent).toHaveLength(0);
    svc.setSharing(true);
    svc.updateOwn(POS);
    expect(f.sent).toHaveLength(1);
    svc.updateOwn({ ...POS, lat: 9.67 });
    expect(f.sent).toHaveLength(1); // later fixes wait for the interval
    tick();
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1].channel).toBe(LinkChannel.GEO);
  });

  it('sends to a new link at once and stops when sharing is off', () => {
    const { f, svc, tick } = setup();
    svc.setSharing(true);
    svc.updateOwn(POS);
    f.establish('L2');
    expect(f.sent.map((s) => s.linkId)).toEqual(['L1', 'L2']);
    svc.setSharing(false);
    tick();
    f.establish('L3');
    expect(f.sent).toHaveLength(2);
  });

  it('keeps received positions per peer and drops stale ones', () => {
    const { f, svc, advance, tick } = setup();
    const seen: number[] = [];
    svc.subscribe((list) => seen.push(list.length));
    f.deliver(encodeGeoMessage(POS), 'AA'.repeat(32));
    f.deliver(encodeGeoMessage({ ...POS, lat: 9.7 }), 'aa'.repeat(32));
    f.deliver(Uint8Array.of(9, 9), 'cc'.repeat(32));
    f.deliver(encodeGeoMessage(POS), null);
    expect(svc.list()).toHaveLength(1);
    expect(svc.list()[0].lat).toBeCloseTo(9.7, 6);
    expect(svc.list()[0].peerIdHex).toBe('aa'.repeat(32));
    advance(GEO_STALE_MS + 1);
    expect(svc.list()).toHaveLength(0);
    tick();
    expect(seen).toEqual([1, 1, 0]);
  });
});
