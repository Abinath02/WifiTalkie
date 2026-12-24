/**
 * Weather and daylight aids (ADR-063). Pure arithmetic: no network, no forecast.
 *
 * Sources: wind chill and heat index formulas and the heat classes from the US National Weather
 * Service; frostbite times from Environment Canada. docs/FIELDS.md has the links.
 */
import type { FieldId } from './types';

const toF = (c: number) => c * 1.8 + 32;
const toC = (f: number) => (f - 32) / 1.8;

export type RiskLevel = 0 | 1 | 2 | 3 | 4;

export interface Advice {
  level: RiskLevel;
  title: string;
  text: string;
}

/** Felt temperature in °C, or null outside the formula (above 10 °C, or almost no wind). */
export function windChillC(tempC: number, windKmh: number): number | null {
  const mph = windKmh / 1.609344;
  if (!(tempC <= 10) || !(mph > 3)) return null;
  const v = mph ** 0.16;
  const t = toF(tempC);
  return toC(35.74 + 0.6215 * t - 35.75 * v + 0.4275 * t * v);
}

/** How fast bare skin freezes at a felt temperature. */
export function frostbiteAdvice(feltC: number): Advice {
  if (feltC <= -55)
    return {
      level: 4,
      title: 'Skin freezes in 2 minutes or less',
      text: 'Stay inside. Go out only in an emergency.',
    };
  if (feltC <= -48)
    return {
      level: 4,
      title: 'Skin freezes in less than 5 minutes',
      text: 'Stay inside if you can. No bare skin at all.',
    };
  if (feltC <= -40)
    return {
      level: 3,
      title: 'Skin freezes in 5 to 10 minutes',
      text: 'Cover all skin. Work in pairs and check faces for white spots.',
    };
  if (feltC <= -28)
    return {
      level: 2,
      title: 'Skin freezes in 10 to 30 minutes',
      text: 'Cover all skin. Warm up often and check fingers, nose and ears.',
    };
  if (feltC <= -10)
    return {
      level: 1,
      title: 'Cold: frostbite is possible after a long time',
      text: 'Dress in layers, keep dry, wear a hat and gloves.',
    };
  return {
    level: 0,
    title: 'Low risk of frostbite',
    text: 'You can still get too cold, faster in wet clothes.',
  };
}

/** Wind by what it does, for people without a wind meter (Beaufort scale). */
export const WIND_SIGNS: readonly { kmh: number; label: string }[] = [
  { kmh: 0, label: 'Calm' },
  { kmh: 15, label: 'Leaves move' },
  { kmh: 25, label: 'Dust and small branches move' },
  { kmh: 45, label: 'Large branches move' },
  { kmh: 70, label: 'Hard to walk' },
];

/** The heat index table of the National Weather Service ends here (137 °F). */
export const HEAT_INDEX_MAX_C = 58;

/** Felt temperature in the shade in °C, capped at HEAT_INDEX_MAX_C. */
export function heatIndexC(tempC: number, humidity: number): number {
  const t = toF(tempC);
  const rh = Math.min(Math.max(humidity, 0), 100);
  const simple = (0.5 * (t + 61 + (t - 68) * 1.2 + rh * 0.094) + t) / 2;
  let hi = simple;
  if (simple >= 80) {
    hi =
      -42.379 +
      2.04901523 * t +
      10.14333127 * rh -
      0.22475541 * t * rh -
      0.00683783 * t * t -
      0.05481717 * rh * rh +
      0.00122874 * t * t * rh +
      0.00085282 * t * rh * rh -
      0.00000199 * t * t * rh * rh;
    if (rh < 13 && t >= 80 && t <= 112)
      hi -= ((13 - rh) / 4) * Math.sqrt((17 - Math.abs(t - 95)) / 17);
    else if (rh > 85 && t >= 80 && t <= 87) hi += ((rh - 85) / 10) * ((87 - t) / 5);
  }
  return Math.min(toC(hi), HEAT_INDEX_MAX_C);
}

export function heatAdvice(feltC: number): Advice {
  const f = toF(feltC);
  if (f >= 125)
    return {
      level: 4,
      title: 'Extreme danger: heatstroke is very likely',
      text: 'Stop work. Go to a cool place.',
    };
  if (f >= 103)
    return {
      level: 3,
      title: 'Danger: heatstroke is possible',
      text: 'Only urgent work, with long breaks in the shade. Nobody alone.',
    };
  if (f >= 90)
    return {
      level: 2,
      title: 'Extreme caution: cramps and heat exhaustion',
      text: 'Drink often, take breaks in the shade, watch each other.',
    };
  if (f >= 80)
    return {
      level: 1,
      title: 'Caution: work makes you tired faster',
      text: 'Drink before you are thirsty.',
    };
  return {
    level: 0,
    title: 'Low risk from heat',
    text: 'Heavy work and thick clothes can still make you too hot.',
  };
}

/** After the last thunder. */
export const STORM_WAIT_MS = 30 * 60_000;
/** Longer than this between flash and thunder, and they hardly belong together. */
export const THUNDER_MAX_SEC = 90;

/** Distance of a lightning strike in km from the seconds between flash and thunder. */
export function lightningKm(seconds: number): number {
  return Math.max(0, seconds) * 0.343;
}

export type SunTimes =
  { kind: 'day'; riseMs: number; setMs: number } | { kind: 'alwaysUp' } | { kind: 'alwaysDown' };

const DAY_MS = 86_400_000;
const RAD = Math.PI / 180;

/** Sunrise and sunset of the solar day around `nowMs` (NOAA's approximation, good to minutes). */
export function sunTimes(lat: number, lon: number, nowMs: number): SunTimes {
  // The UTC day whose noon at this longitude is nearest to now.
  const day = Math.round((nowMs - (12 - lon / 15) * 3_600_000) / DAY_MS);
  const midnight = day * DAY_MS;
  const yearStart = Date.UTC(new Date(midnight).getUTCFullYear(), 0, 1);
  const g = ((2 * Math.PI) / 365) * ((midnight - yearStart) / DAY_MS - lon / 360);
  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const decl =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);
  const phi = Math.min(Math.max(lat, -89.9), 89.9) * RAD;
  const cosHour =
    Math.cos(90.833 * RAD) / (Math.cos(phi) * Math.cos(decl)) - Math.tan(phi) * Math.tan(decl);
  if (cosHour < -1) return { kind: 'alwaysUp' };
  if (cosHour > 1) return { kind: 'alwaysDown' };
  const noonMs = midnight + (720 - 4 * lon - eqTimeMin) * 60_000;
  const halfMs = (Math.acos(cosHour) / RAD) * 4 * 60_000;
  return { kind: 'day', riseMs: noonMs - halfMs, setMs: noonMs + halfMs };
}

/** Kept free before sunset when the turning time is worked out. */
export const DAYLIGHT_RESERVE_MS = 30 * 60_000;

/** When to turn round to be back by the same way before dark; null when it is too late for that. */
export function turnBackMs(setMs: number, nowMs: number): number | null {
  const left = setMs - DAYLIGHT_RESERVE_MS - nowMs;
  return left > 0 ? nowMs + left / 2 : null;
}

export const TOOL_IDS = ['storm', 'daylight', 'heat', 'cold'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

const FIELD_TOOLS: Record<FieldId, readonly ToolId[]> = {
  mine: ['heat', 'storm'],
  construction: ['storm', 'heat', 'cold'],
  forest: ['daylight', 'storm', 'heat'],
  mountain: ['cold', 'storm', 'daylight'],
  polar: ['cold', 'daylight'],
  desert: ['heat', 'daylight'],
  sea: ['storm', 'daylight', 'cold'],
  rescue: ['heat', 'storm', 'cold'],
  event: ['storm', 'heat'],
  factory: ['heat', 'cold'],
  farm: ['storm', 'heat', 'daylight'],
  general: ['storm', 'daylight', 'heat', 'cold'],
};

/** The field's tools first, then the others: nobody loses one by the choice of field. */
export function orderedTools(field: FieldId): ToolId[] {
  const own = FIELD_TOOLS[field];
  return [...own, ...TOOL_IDS.filter((t) => !own.includes(t))];
}
