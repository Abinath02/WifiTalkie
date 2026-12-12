import {
  JOIN_REQUEST_TEXT_PREFIX,
  type PublicIdentityState,
  TEAM_INVITE_TEXT_PREFIX,
  WELCOME_TEXT_PREFIX,
} from '../../core/identity';

/**
 * Where this device is in team onboarding (ADR-034):
 * - none: no team; create one or paste an invite.
 * - joining: an invite is pinned (team known) but no welcome yet.
 * - admin / member: in a team.
 */
export type TeamStage = 'none' | 'joining' | 'admin' | 'member';

export function deriveTeamStage(state: PublicIdentityState | null): TeamStage {
  if (state === null) return 'none';
  if (state.status === 'admin') return 'admin';
  if (state.status === 'member') return 'member';
  return state.teamId !== null ? 'joining' : 'none';
}

export type OnboardingCodeKind = 'invite' | 'joinRequest' | 'welcome' | 'unknown';

/** Classifies a pasted code by its prefix so a wrong paste gets a clear message. */
export function classifyOnboardingCode(text: string): OnboardingCodeKind {
  const t = text.trim();
  if (t.startsWith(TEAM_INVITE_TEXT_PREFIX)) return 'invite';
  if (t.startsWith(JOIN_REQUEST_TEXT_PREFIX)) return 'joinRequest';
  if (t.startsWith(WELCOME_TEXT_PREFIX)) return 'welcome';
  return 'unknown';
}

const KIND_LABEL: Record<OnboardingCodeKind, string> = {
  invite: 'a team invite',
  joinRequest: 'a join request',
  welcome: 'a welcome code',
  unknown: 'not a WifiTalkie code',
};

/** Null if `text` is the expected kind, else a short user-facing message. */
export function wrongCodeMessage(text: string, expected: OnboardingCodeKind): string | null {
  if (text.trim().length === 0) return 'Paste a code first.';
  const kind = classifyOnboardingCode(text);
  if (kind === expected) return null;
  return `That is ${KIND_LABEL[kind]}; expected ${KIND_LABEL[expected]}.`;
}
