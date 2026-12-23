/**
 * Field profiles (ADR-061): where a team works, who is on it, and what the app shows for it.
 * Static content, so it works with no network.
 */

export const FIELD_IDS = [
  'mine',
  'construction',
  'forest',
  'mountain',
  'polar',
  'desert',
  'sea',
  'rescue',
  'event',
  'factory',
  'farm',
  'general',
] as const;

export type FieldId = (typeof FIELD_IDS)[number];

export type ActorRole = 'member' | 'supervisor' | 'admin';

/** A job in the field and the team role that suits it. */
export interface FieldActor {
  id: string;
  name: string;
  role: ActorRole;
  does: string;
}

export interface GuideTopic {
  id: string;
  title: string;
  points: readonly string[];
}

export interface ChecklistItem {
  id: string;
  text: string;
}

/** Settings a field suggests; the first-time questions let the user change them. */
export interface FieldDefaults {
  noisy: boolean;
  handsFree: boolean;
  alone: boolean;
  longShift: boolean;
  bigButtons: boolean;
}

export interface FieldProfile {
  id: FieldId;
  name: string;
  tagline: string;
  /** Ionicons name (checked by a test against the icon font). */
  icon: string;
  accent: { fg: string; dim: string };
  actors: readonly FieldActor[];
  quickMessages: readonly string[];
  checklist: readonly ChecklistItem[];
  /** What Wi-Fi can and cannot do here. */
  wifi: readonly string[];
  notes: readonly GuideTopic[];
  survival: readonly GuideTopic[];
  /** First aid cards in the order they matter here. */
  firstAid: readonly string[];
  /** Suggested check-in interval in minutes. */
  checkInMin: number;
  defaults: FieldDefaults;
}

export interface FirstAidCard {
  id: string;
  title: string;
  /** How to recognise it. */
  signs: readonly string[];
  steps: readonly string[];
  donts: readonly string[];
  source: string;
  url: string;
}
