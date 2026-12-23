import { create } from 'zustand';

import type { FieldId } from '../core/fields';
import type { AccountRecord, AccountResult, NewAccount, OwnLogin } from '../services/accounts';
import {
  LOGIN_ENTERED_KEY,
  LOGIN_LOCKED_KEY,
  accountService,
  goOffline,
  watchAccountUse,
} from '../services/accountsInstance';
import { prefsStore } from '../services/prefs';

import { useFieldStore } from './useFieldStore';
import { useIdentityStore } from './useIdentityStore';

/** loading: not known yet; login: the login page is shown; open: the app is shown. */
export type LoginGate = 'loading' | 'login' | 'open';

interface AccountStoreState {
  gate: LoginGate;
  /** The phone holds a team and is behind its password ("Log out"). */
  locked: boolean;
  own: OwnLogin | null;
  accounts: AccountRecord[];
  /** The admin dashboard is open over the app. */
  adminOpen: boolean;

  load: () => Promise<void>;
  /** "Look around" and the invite codes: the app without a login. */
  enterAsGuest: () => void;
  /** Shows the login page again, e.g. to use a login card. */
  openLogin: () => void;
  loginWithCard: (card: string, username: string, password: string) => Promise<string | null>;
  unlock: (username: string, password: string) => Promise<string | null>;
  createTeam: (input: {
    teamName: string;
    name: string;
    username: string;
    password: string;
  }) => Promise<string | null>;
  setPassword: (username: string, password: string) => Promise<string | null>;
  changePassword: (current: string, next: string) => Promise<string | null>;
  logOut: () => Promise<string | null>;
  setAdminOpen: (open: boolean) => void;
  refreshAccounts: () => Promise<void>;
  createAccount: (input: NewAccount) => ReturnType<typeof accountService.createAccount>;
  removeAccount: (peerIdHex: string) => Promise<string | null>;
}

/**
 * Login state for the screens (ADR-062). Passwords and login cards pass through its functions
 * and are never kept here.
 */
export const useAccountStore = create<AccountStoreState>((set, get) => {
  const enter = () => {
    set({ gate: 'open', locked: false });
    void prefsStore.set(LOGIN_ENTERED_KEY, '1');
  };
  const entered = (res: AccountResult<OwnLogin>): string | null => {
    if (!res.ok) return res.message;
    if (res.value.username !== '') set({ own: res.value });
    enter();
    return null;
  };

  return {
    gate: 'loading',
    locked: false,
    own: null,
    accounts: [],
    adminOpen: false,

    load: async () => {
      try {
        if ((await prefsStore.get(LOGIN_LOCKED_KEY)) !== null) {
          const own = await accountService.ownLogin();
          // Without a stored password there is nothing to ask for.
          if (own !== null) {
            set({ gate: 'login', locked: true, own });
            return;
          }
        }
        if ((await prefsStore.get(LOGIN_ENTERED_KEY)) !== null) {
          set({ gate: 'open' });
          set({ own: await accountService.ownLogin() });
          return;
        }
        await useIdentityStore.getState().refresh();
        const { publicState } = useIdentityStore.getState();
        // A phone that was in a team, or joining one, before there was a login page stays in.
        if (publicState === null || publicState.teamId !== null) enter();
        else set({ gate: 'login' });
      } catch {
        // Never keep someone out of the app (and the SOS button) because a setting is unreadable.
        set({ gate: 'open' });
      }
    },

    enterAsGuest: enter,
    openLogin: () => set({ gate: 'login', locked: false }),

    loginWithCard: async (card, username, password) => {
      const res = await accountService.loginWithCard(card, username, password);
      await useIdentityStore.getState().refresh();
      if (res.ok) {
        set({ accounts: [] });
        useFieldStore.getState().suggest(res.value.field);
      }
      return entered(res);
    },

    unlock: async (username, password) => entered(await accountService.unlock(username, password)),

    createTeam: async ({ teamName, name, username, password }) => {
      const identity = useIdentityStore.getState();
      // The password first: a team without a working login would be a surprise after "Log out".
      const own = await accountService.setOwnLogin(username, password, null);
      if (!own.ok) return own.message;
      if (!(await identity.createTeam(teamName.trim(), name.trim()))) {
        await accountService.forget();
        return useIdentityStore.getState().error?.message ?? 'The team could not be created.';
      }
      return entered(own);
    },

    setPassword: async (username, password) => {
      const field: FieldId | null = useFieldStore.getState().setup?.fieldId ?? null;
      const res = await accountService.setOwnLogin(username, password, field);
      if (!res.ok) return res.message;
      set({ own: res.value });
      return null;
    },

    changePassword: async (current, next) => {
      const res = await accountService.changePassword(current, next);
      return res.ok ? null : res.message;
    },

    logOut: async () => {
      if ((await accountService.ownLogin()) === null) return 'Set a password first.';
      if (!(await prefsStore.set(LOGIN_LOCKED_KEY, '1'))) return 'Could not log out. Try again.';
      await goOffline();
      set({ gate: 'login', locked: true, adminOpen: false });
      return null;
    },

    setAdminOpen: (adminOpen) => set({ adminOpen }),

    refreshAccounts: async () => set({ accounts: await accountService.accounts() }),

    createAccount: async (input) => {
      const res = await accountService.createAccount(input);
      await get().refreshAccounts();
      return res;
    },

    removeAccount: async (peerIdHex) => {
      const error = await accountService.removeAccount(peerIdHex);
      await get().refreshAccounts();
      return error;
    },
  };
});

/** Keeps "in use" of the admin's accounts current; returns a function that stops it. */
export function startAccounts(): () => void {
  return watchAccountUse(() => void useAccountStore.getState().refreshAccounts());
}
