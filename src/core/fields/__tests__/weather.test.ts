import {
  FIELD_IDS,
  HEAT_INDEX_MAX_C,
  TOOL_IDS,
  WIND_SIGNS,
  frostbiteAdvice,
  heatAdvice,
  heatIndexC,
  lightningKm,
  orderedTools,
  sunTimes,
  turnBackMs,
  windChillC,
} from '../index';

const toC = (f: number) => (f - 32) / 1.8;
const toF = (c: number) => c * 1.8 + 32;
const MPH = 1.609344;

describe('wind chill', () => {
  it('matches the National Weather Service: 0 °F at 15 mph feels like -19 °F', () => {
    expect(Math.round(toF(windChillC(toC(0), 15 * MPH)!))).toBe(-19);
  });

  it('is only defined for cold air and some wind', () => {
    expect(windChillC(10.1, 30)).toBeNull();
    expect(windChillC(0, 3 * MPH)).toBeNull();
    expect(windChillC(NaN, 30)).toBeNull();
    expect(windChillC(0, 30)).toBeLessThan(0);
  });

  it('gets colder with every wind step, and never warmer than the air', () => {
    for (let t = -60; t <= 5; t += 5) {
      const felt = WIND_SIGNS.map((w) => windChillC(t, w.kmh) ?? t);
      for (let i = 1; i < felt.length; i += 1) expect(felt[i]).toBeLessThan(felt[i - 1]);
    }
  });

  it('gives the frostbite times of Environment Canada', () => {
    const level = (c: number) => frostbiteAdvice(c).title;
    expect(level(-27.9)).toMatch(/after a long time/);
    expect(level(-28)).toMatch(/10 to 30/);
    expect(level(-40)).toMatch(/5 to 10/);
    expect(level(-48)).toMatch(/less than 5/);
    expect(level(-55)).toMatch(/2 minutes or less/);
    expect(frostbiteAdvice(5).level).toBe(0);
  });
});

describe('heat index', () => {
  const hiF = (f: number, rh: number) => Math.round(toF(heatIndexC(toC(f), rh)));

  it('matches the National Weather Service table', () => {
    expect(hiF(90, 60)).toBe(100);
    expect(hiF(100, 40)).toBe(109);
    expect(hiF(86, 90)).toBe(105);
    expect(hiF(80, 40)).toBe(80);
  });

  it('uses both corrections', () => {
    // RH below 13 % lowers it, RH above 85 % raises it.
    expect(hiF(100, 5)).toBeLessThan(hiF(100, 13));
    expect(hiF(82, 100)).toBeGreaterThan(hiF(82, 85));
  });

  it('stays finite and capped everywhere the buttons can go', () => {
    for (let t = 20; t <= 50; t += 1) {
      for (let rh = 0; rh <= 100; rh += 5) {
        const v = heatIndexC(t, rh);
        expect(v).toBeGreaterThan(15);
        expect(v).toBeLessThanOrEqual(HEAT_INDEX_MAX_C);
      }
      // More humidity never feels cooler by more than a rounding step.
      for (let rh = 20; rh <= 100; rh += 5) {
        expect(heatIndexC(t, rh)).toBeGreaterThan(heatIndexC(t, rh - 5) - 0.6);
      }
    }
  });

  it('has the four classes', () => {
    expect([79, 80, 90, 103, 125].map((f) => heatAdvice(toC(f) + 0.001).level)).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });
});

describe('lightning', () => {
  it('is one kilometre for about three seconds', () => {
    expect(lightningKm(3)).toBeCloseTo(1, 1);
    expect(lightningKm(-1)).toBe(0);
  });
});

describe('daylight', () => {
  const near = (ms: number, iso: string) =>
    expect(Math.abs(ms - Date.parse(iso))).toBeLessThan(4 * 60_000);
  const day = (lat: number, lon: number, iso: string) => {
    const s = sunTimes(lat, lon, Date.parse(iso));
    if (s.kind !== 'day') throw new Error(s.kind);
    return s;
  };

  it('knows sunrise and sunset, east and west', () => {
    // Greenwich, summer and winter solstice; Sydney.
    const june = day(51.48, 0, '2026-06-21T12:00:00Z');
    near(june.riseMs, '2026-06-21T03:43:00Z');
    near(june.setMs, '2026-06-21T20:21:00Z');
    const dec = day(51.48, 0, '2026-12-21T12:00:00Z');
    near(dec.riseMs, '2026-12-21T08:04:00Z');
    near(dec.setMs, '2026-12-21T15:53:00Z');
    const sydney = day(-33.87, 151.21, '2026-12-21T23:00:00Z');
    near(sydney.riseMs, '2026-12-21T18:41:00Z');
    near(sydney.setMs, '2026-12-22T09:05:00Z');
  });

  it('is about twelve hours at an equinox on the equator', () => {
    const s = day(0, 80, '2026-03-20T06:00:00Z');
    expect((s.setMs - s.riseMs) / 3_600_000).toBeCloseTo(12.1, 1);
  });

  it('takes the day around now at every longitude', () => {
    for (let lon = -180; lon <= 180; lon += 15) {
      for (let h = 0; h < 24; h += 3) {
        const now = Date.UTC(2026, 2, 20, h);
        const s = day0(lon, now);
        const noon = (s.riseMs + s.setMs) / 2;
        expect(Math.abs(noon - now)).toBeLessThanOrEqual(12.2 * 3_600_000);
      }
    }
    function day0(lon: number, now: number) {
      const s = sunTimes(10, lon, now);
      if (s.kind !== 'day') throw new Error(s.kind);
      return s;
    }
  });

  it('knows polar day and polar night, and survives the poles', () => {
    expect(sunTimes(69.65, 18.96, Date.parse('2026-12-21T12:00:00Z')).kind).toBe('alwaysDown');
    expect(sunTimes(69.65, 18.96, Date.parse('2026-06-21T12:00:00Z')).kind).toBe('alwaysUp');
    expect(sunTimes(-90, 0, Date.parse('2026-12-21T12:00:00Z')).kind).toBe('alwaysUp');
    expect(sunTimes(90, 0, Date.parse('2026-12-21T12:00:00Z')).kind).toBe('alwaysDown');
  });

  it('turns round half way, with 30 minutes to spare', () => {
    const h = 3_600_000;
    expect(turnBackMs(5 * h, 0)).toBe(2.25 * h);
    expect(turnBackMs(0.5 * h, 0)).toBeNull();
    expect(turnBackMs(0, h)).toBeNull();
  });
});

it('every field shows every tool, its own first', () => {
  for (const id of FIELD_IDS) expect([...orderedTools(id)].sort()).toEqual([...TOOL_IDS].sort());
  expect(orderedTools('polar')[0]).toBe('cold');
  expect(orderedTools('desert')[0]).toBe('heat');
});
