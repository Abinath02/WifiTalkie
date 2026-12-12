import {
  chooseMaxZoom,
  cleanPinLabel,
  decodeGeoMessage,
  distanceMeters,
  encodeGeoMessage,
  encodePinText,
  importedMapStyle,
  mapFileSourceUrl,
  parsePinText,
  pinDisplayText,
  tileCount,
  tilesAtZoom,
  type ImportedMapFile,
} from '../index';

describe('pin text', () => {
  it('round-trips position and label', () => {
    const text = encodePinText({ lat: 9.661234, lon: 80.012345, label: 'Gate B' });
    expect(pinDisplayText(text)).toBe('📍 Gate B');
    expect(parsePinText(text)).toEqual({ lat: 9.661234, lon: 80.012345, label: 'Gate B' });
  });

  it('cleans labels and rejects bad markers', () => {
    expect(cleanPinLabel('  a\nb⁣c  ')).toBe('a b c');
    expect(cleanPinLabel('')).toBe('Pin');
    expect(Array.from(cleanPinLabel('x'.repeat(100)))).toHaveLength(40);
    expect(parsePinText('hello')).toBeNull();
    expect(parsePinText('📍 x\n⁣WTPIN1:91.0:0.0:eA')).toBeNull();
    expect(parsePinText('📍 x\n⁣WTPIN1:1.0:2.0')).toBeNull();
    expect(parsePinText('📍 x\n⁣WTPIN1:1e3:2.0:eA')).toBeNull();
    expect(() => encodePinText({ lat: 0, lon: 200, label: 'x' })).toThrow();
  });
});

describe('geo message', () => {
  it('round-trips within 1e-7 degrees', () => {
    const p = { lat: -33.8688197, lon: 151.2092955, accuracyM: 12, atSec: 1_797_100_000 };
    const back = decodeGeoMessage(encodeGeoMessage(p))!;
    expect(back.lat).toBeCloseTo(p.lat, 7);
    expect(back.lon).toBeCloseTo(p.lon, 7);
    expect(back.accuracyM).toBe(12);
    expect(back.atSec).toBe(p.atSec);
  });

  it('rejects malformed bodies', () => {
    const ok = encodeGeoMessage({ lat: 1, lon: 2, accuracyM: 99999, atSec: 5 });
    expect(decodeGeoMessage(ok)!.accuracyM).toBe(65535);
    expect(decodeGeoMessage(ok.slice(0, 14))).toBeNull();
    expect(decodeGeoMessage(Uint8Array.of(2, ...ok.slice(1)))).toBeNull();
    const bad = ok.slice();
    new DataView(bad.buffer).setInt32(1, 950_000_000); // 95°
    expect(decodeGeoMessage(bad)).toBeNull();
  });
});

describe('tiles', () => {
  const town = { south: 9.64, west: 80.0, north: 9.68, east: 80.04 };

  it('counts tiles per zoom', () => {
    expect(tilesAtZoom({ south: -80, west: -180, north: 80, east: 179.99 }, 0)).toBe(1);
    expect(tilesAtZoom({ south: -80, west: -180, north: 80, east: 179.99 }, 1)).toBe(4);
    expect(tileCount(town, 10, 10)).toBe(1);
    expect(tileCount(town, 10, 14)).toBeGreaterThan(tileCount(town, 10, 13));
  });

  it('picks the deepest zoom under the limit', () => {
    const z = chooseMaxZoom(town, 10, 14, 3000)!;
    expect(z).toBe(14);
    expect(tileCount(town, 10, z)).toBeLessThanOrEqual(3000);
    const region = { south: 6, west: 79.5, north: 10, east: 82 };
    const r = chooseMaxZoom(region, 8, 14, 3000)!;
    expect(r).toBeLessThan(14);
    expect(tileCount(region, 8, r)).toBeLessThanOrEqual(3000);
    expect(tileCount(region, 8, r + 1)).toBeGreaterThan(3000);
    expect(chooseMaxZoom({ south: -60, west: -170, north: 70, east: 170 }, 8, 14, 3000)).toBeNull();
  });

  it('measures distance', () => {
    expect(distanceMeters(0, 0, 0, 1)).toBeGreaterThan(111_000);
    expect(distanceMeters(0, 0, 0, 1)).toBeLessThan(111_400);
    expect(distanceMeters(9.66, 80, 9.66, 80)).toBe(0);
  });
});

describe('imported map style', () => {
  const file: ImportedMapFile = {
    id: 'a',
    name: 'town',
    kind: 'mbtiles',
    format: 'pbf',
    path: '/data/user/0/app/files/wt_maps/a.mbtiles',
    minZoom: 0,
    maxZoom: 14,
    bounds: null,
    bytes: 1,
  };

  it('builds source urls', () => {
    expect(mapFileSourceUrl(file)).toBe('mbtiles:///data/user/0/app/files/wt_maps/a.mbtiles');
    expect(mapFileSourceUrl({ kind: 'pmtiles', path: '/x/b.pmtiles' })).toBe(
      'pmtiles://file:///x/b.pmtiles'
    );
  });

  it('uses vector layers without labels, or one raster layer', () => {
    const v = importedMapStyle(file) as { layers: { type: string }[]; glyphs?: string };
    expect(v.glyphs).toBeUndefined();
    expect(v.layers.some((l) => l.type === 'symbol')).toBe(false);
    expect(v.layers.length).toBeGreaterThan(5);
    const r = importedMapStyle({ ...file, format: 'png' }) as {
      layers: { type: string }[];
      sources: { map: { type: string } };
    };
    expect(r.sources.map.type).toBe('raster');
    expect(r.layers.map((l) => l.type)).toEqual(['background', 'raster']);
  });
});
