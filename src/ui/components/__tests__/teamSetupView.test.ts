import type { PublicIdentityState } from '../../../core/identity';
import { classifyOnboardingCode, deriveTeamStage, wrongCodeMessage } from '../teamSetupView';

const state = (over: Partial<PublicIdentityState>): PublicIdentityState => ({
  status: 'none',
  teamId: null,
  teamName: null,
  fingerprint: null,
  name: null,
  role: null,
  rooms: [],
  devicePeerId: null,
  deviceShortId: null,
  ...over,
});

describe('deriveTeamStage', () => {
  it('maps identity status and a pinned invite to the onboarding stage', () => {
    expect(deriveTeamStage(null)).toBe('none');
    expect(deriveTeamStage(state({}))).toBe('none');
    expect(deriveTeamStage(state({ teamId: 'ab', teamName: 'Alpha' }))).toBe('joining');
    expect(deriveTeamStage(state({ status: 'admin', teamId: 'ab' }))).toBe('admin');
    expect(deriveTeamStage(state({ status: 'member', teamId: 'ab' }))).toBe('member');
  });
});

describe('onboarding codes', () => {
  it('classifies codes by prefix, ignoring surrounding whitespace', () => {
    expect(classifyOnboardingCode('  WTINV1:abc ')).toBe('invite');
    expect(classifyOnboardingCode('WTREQ1:abc')).toBe('joinRequest');
    expect(classifyOnboardingCode('WTWEL1:abc')).toBe('welcome');
    expect(classifyOnboardingCode('hello')).toBe('unknown');
  });

  it('explains a wrong or empty paste', () => {
    expect(wrongCodeMessage('WTWEL1:x', 'welcome')).toBeNull();
    expect(wrongCodeMessage('   ', 'invite')).toBe('Paste a code first.');
    expect(wrongCodeMessage('WTREQ1:x', 'welcome')).toBe(
      'That is a join request; expected a welcome code.'
    );
    expect(wrongCodeMessage('nope', 'invite')).toBe(
      'That is not a WifiTalkie code; expected a team invite.'
    );
  });
});
