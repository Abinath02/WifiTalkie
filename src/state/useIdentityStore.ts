import { create } from 'zustand';

import { base64UrlDecode, base64UrlEncode, type BackupSecret } from '../core/crypto';
import type {
  IdentityError,
  IdentityResult,
  MemberRoleValue,
  ParsedInvitePreview,
  PublicIdentityState,
} from '../core/identity';
import { chatService } from '../services/chat';
import { getEngineStatus } from '../services/engine';
import { identityService } from '../services/identity';
import { linkService } from '../services/link';

const BACKUP_TEXT_PREFIX = 'WTB1:';

export interface ExportedRecoveryBackupText {
  backupText: string;
  recoveryCode: string;
}

interface IdentityStoreState {
  publicState: PublicIdentityState | null;
  loading: boolean;
  error: IdentityError | null;
  pendingInvite: ParsedInvitePreview | null;
  lastInviteText: string | null;
  lastJoinRequestText: string | null;
  lastWelcomeText: string | null;

  clearError: () => void;
  refresh: () => Promise<void>;
  createTeam: (teamName: string, adminName: string) => Promise<boolean>;
  parseInvite: (text: string) => boolean;
  confirmInvite: () => Promise<boolean>;
  createJoinRequest: (name: string) => Promise<boolean>;
  issueWelcome: (joinRequestText: string, role: MemberRoleValue) => Promise<boolean>;
  acceptWelcome: (text: string) => Promise<boolean>;
  exportRootBackupRecoveryCode: () => Promise<IdentityResult<ExportedRecoveryBackupText>>;
  exportRootBackupText: (passphrase: string) => Promise<IdentityResult<string>>;
  importRootBackupText: (text: string, secret: string | BackupSecret) => Promise<boolean>;
  wipe: () => Promise<void>;
}

/**
 * Public-only Zustand store for identity UI state and actions.
 * NEVER stores private seeds, root keys, room keys, or passphrases.
 */
export const useIdentityStore = create<IdentityStoreState>((set) => ({
  publicState: null,
  loading: false,
  error: null,
  pendingInvite: null,
  lastInviteText: null,
  lastJoinRequestText: null,
  lastWelcomeText: null,

  clearError: () => set({ error: null }),

  refresh: async () => {
    set({ loading: true, error: null });
    const stateRes = await identityService.getPublicState();
    if (!stateRes.ok) {
      set({ loading: false, error: stateRes.error, publicState: null });
      return;
    }
    const inviteRes = await identityService.getCurrentInvite();
    set({
      loading: false,
      publicState: stateRes.value,
      lastInviteText: inviteRes.ok && inviteRes.value ? inviteRes.value.inviteText : null,
      error: null,
    });
  },

  createTeam: async (teamName, adminName) => {
    set({ loading: true, error: null });
    const res = await identityService.createTeam(teamName, adminName);
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    await chatService.markIdentityBornWithDb();
    await linkService.syncIdentityToEngine(getEngineStatus().state === 'RUNNING');
    const stateRes = await identityService.getPublicState();
    set({
      loading: false,
      publicState: stateRes.ok ? stateRes.value : null,
      lastInviteText: res.value.inviteText,
      pendingInvite: null,
      error: stateRes.ok ? null : stateRes.error,
    });
    return stateRes.ok;
  },

  parseInvite: (text) => {
    const res = identityService.parseInvite(text);
    if (!res.ok) {
      set({ error: res.error, pendingInvite: null });
      return false;
    }
    set({ pendingInvite: res.value, error: null });
    return true;
  },

  confirmInvite: async () => {
    set({ loading: true, error: null });
    const res = await identityService.confirmInvite();
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    const stateRes = await identityService.getPublicState();
    set({
      loading: false,
      pendingInvite: null,
      publicState: stateRes.ok ? stateRes.value : null,
      error: stateRes.ok ? null : stateRes.error,
    });
    return stateRes.ok;
  },

  createJoinRequest: async (name) => {
    set({ loading: true, error: null });
    const res = await identityService.createJoinRequest(name);
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    const stateRes = await identityService.getPublicState();
    set({
      loading: false,
      lastJoinRequestText: res.value.requestText,
      publicState: stateRes.ok ? stateRes.value : null,
      error: stateRes.ok ? null : stateRes.error,
    });
    return stateRes.ok;
  },

  issueWelcome: async (joinRequestText, role) => {
    set({ loading: true, error: null });
    const res = await identityService.issueWelcome(joinRequestText, role);
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    // The admin knows the new member at once (roster name before their first link/chat).
    await chatService.addMemberCert(res.value.certBytes);
    set({
      loading: false,
      lastWelcomeText: res.value.welcomeText,
      error: null,
    });
    return true;
  },

  acceptWelcome: async (text) => {
    set({ loading: true, error: null });
    const res = await identityService.acceptWelcome(text);
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    await chatService.markIdentityBornWithDb();
    await linkService.syncIdentityToEngine(getEngineStatus().state === 'RUNNING');
    const inviteRes = await identityService.getCurrentInvite();
    set({
      loading: false,
      publicState: res.value,
      lastInviteText: inviteRes.ok && inviteRes.value ? inviteRes.value.inviteText : null,
      error: null,
    });
    return true;
  },

  exportRootBackupRecoveryCode: async () => {
    set({ loading: true, error: null });
    const res = await identityService.exportRootBackup({ kind: 'recoveryCode' });
    set({ loading: false, error: res.ok ? null : res.error });
    if (!res.ok) {
      return res;
    }
    // Backup blob and one-time recovery code are returned to caller only (never persisted in Zustand).
    return {
      ok: true,
      value: {
        backupText: `${BACKUP_TEXT_PREFIX}${base64UrlEncode(res.value.file)}`,
        recoveryCode: res.value.recoveryCode ?? '',
      },
    };
  },

  exportRootBackupText: async (passphrase) => {
    set({ loading: true, error: null });
    const res = await identityService.exportRootBackup({ kind: 'passphrase', passphrase });
    set({ loading: false, error: res.ok ? null : res.error });
    if (!res.ok) {
      return res;
    }
    // Encrypted backup blob is returned to caller only (not persisted in Zustand state).
    return { ok: true, value: `${BACKUP_TEXT_PREFIX}${base64UrlEncode(res.value.file)}` };
  },

  importRootBackupText: async (text, secret) => {
    const trimmed = text.trim();
    const rawEncoded = trimmed.startsWith(BACKUP_TEXT_PREFIX)
      ? trimmed.slice(BACKUP_TEXT_PREFIX.length)
      : trimmed;
    const decoded = base64UrlDecode(rawEncoded);
    if (decoded === null || decoded.byteLength === 0) {
      set({
        error: {
          code: 'BACKUP_FAILED',
          message: 'Invalid backup text encoding',
        },
      });
      return false;
    }

    set({ loading: true, error: null });
    const res = await identityService.importRootBackup(decoded, secret);
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    const stateRes = await identityService.getPublicState();
    set({
      loading: false,
      publicState: stateRes.ok ? stateRes.value : null,
      error: stateRes.ok ? null : stateRes.error,
    });
    return stateRes.ok;
  },

  wipe: async () => {
    set({ loading: true, error: null });
    linkService.clearCredentials();
    await chatService.wipe();
    const stateRes = await identityService.getPublicState();
    set({
      loading: false,
      publicState: stateRes.ok ? stateRes.value : null,
      pendingInvite: null,
      lastInviteText: null,
      lastJoinRequestText: null,
      lastWelcomeText: null,
      error: stateRes.ok ? null : stateRes.error,
    });
  },
}));
