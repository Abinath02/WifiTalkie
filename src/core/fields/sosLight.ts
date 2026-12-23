/** Morse SOS for the screen light (ADR-061): 3 short, 3 long, 3 short, then a pause. */
export interface LightStep {
  on: boolean;
  ms: number;
}

/**
 * One unit. A dot and its gap take 600 ms, which is under 2 flashes per second; more than 3 per
 * second can trigger seizures.
 */
export const LIGHT_UNIT_MS = 300;

export function sosLightSteps(unitMs = LIGHT_UNIT_MS): LightStep[] {
  const out: LightStep[] = [];
  [1, 3, 1].forEach((len, letter) => {
    for (let i = 0; i < 3; i += 1) {
      out.push({ on: true, ms: len * unitMs });
      const lastInLetter = i === 2;
      out.push({ on: false, ms: unitMs * (lastInLetter ? (letter === 2 ? 7 : 3) : 1) });
    }
  });
  return out;
}
