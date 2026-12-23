import { fieldProfile, isFieldId } from './profiles';
import type { FieldDefaults, FieldId, FieldProfile } from './types';

/** The answers to the first-time questions (ADR-061). Kept on this phone. */
export interface FieldSetup extends FieldDefaults {
  fieldId: FieldId;
  actorId: string;
}

export function defaultSetup(fieldId: FieldId): FieldSetup {
  const p = fieldProfile(fieldId);
  return { fieldId, actorId: p.actors[0].id, ...p.defaults };
}

/** The four switches of the app that the answers set. */
export interface SetupSwitches {
  noiseSuppression: boolean;
  vox: boolean;
  manDown: boolean;
  powerSaver: boolean;
}

export function switchesFor(s: FieldSetup): SetupSwitches {
  return {
    noiseSuppression: s.noisy,
    vox: s.handsFree,
    manDown: s.alone,
    powerSaver: s.longShift,
  };
}

const FLAGS = ['noisy', 'handsFree', 'alone', 'longShift', 'bigButtons'] as const;

/** Reads a stored setup; null when it is missing or broken. Unknown jobs fall back to the first. */
export function parseSetup(json: string | null): FieldSetup | null {
  if (json === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!isFieldId(o.fieldId)) return null;
  const out = defaultSetup(o.fieldId);
  if (fieldProfile(o.fieldId).actors.some((a) => a.id === o.actorId)) {
    out.actorId = o.actorId as string;
  }
  for (const f of FLAGS) if (typeof o[f] === 'boolean') out[f] = o[f];
  return out;
}

export interface ChecklistState {
  fieldId: FieldId;
  /** Local date the ticks belong to, "2026-12-23". */
  day: string;
  done: string[];
}

export function localDay(nowMs: number): string {
  const d = new Date(nowMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The ticks for today; yesterday's list or another field starts empty. */
export function checklistToday(
  raw: ChecklistState | null,
  fieldId: FieldId,
  day: string
): ChecklistState {
  if (raw !== null && raw.fieldId === fieldId && raw.day === day) {
    const known = new Set(fieldProfile(fieldId).checklist.map((c) => c.id));
    return { fieldId, day, done: raw.done.filter((id) => known.has(id)) };
  }
  return { fieldId, day, done: [] };
}

export function parseChecklist(json: string | null): ChecklistState | null {
  if (json === null) return null;
  try {
    const o = JSON.parse(json) as Partial<ChecklistState> | null;
    if (o === null || !isFieldId(o.fieldId) || typeof o.day !== 'string') return null;
    if (!Array.isArray(o.done)) return null;
    return { fieldId: o.fieldId, day: o.day, done: o.done.filter((d) => typeof d === 'string') };
  } catch {
    return null;
  }
}

/** Chat text for a finished (or unfinished) checklist: what is open is named. */
export function checklistText(profile: FieldProfile, done: readonly string[]): string {
  const open = profile.checklist.filter((c) => !done.includes(c.id));
  const n = profile.checklist.length;
  if (open.length === 0) return `☑️ ${profile.name} checklist done (${n} of ${n})`;
  return `☑️ ${profile.name} checklist: ${n - open.length} of ${n}. Open: ${open
    .map((c) => c.text)
    .join('; ')}`;
}
