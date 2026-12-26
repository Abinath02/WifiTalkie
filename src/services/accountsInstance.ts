import { useEngineStore } from '../state/useEngineStore';
import { useIdentityStore } from '../state/useIdentityStore';
import { useMembersStore } from '../state/useMembersStore';

import { AccountService } from './accounts';
import { chatService } from './chat';
import { nativePasswordKdf } from './engine';
import { identityService } from './identity';
import { linkService } from './link';
import { fileStorage } from './linkSyncInstance';
import { prefsStore } from './prefs';
import { expoRandomSource } from './random';
import { expoSecureStore } from './secureStore';

export { ACCOUNTS_KEY, LOGIN_ENTERED_KEY, LOGIN_LOCKED_KEY } from './accounts';

/** "Log out" and a change of team end all links and the microphone. */
export async function goOffline(): Promise<void> {
  if (useEngineStore.getState().state === 'RUNNING') await useEngineStore.getState().stop();
}

/** App-wide account service (ADR-062). */
export const accountService: AccountService = new AccountService({
  secrets: expoSecureStore,
  prefs: prefsStore,
  identity: identityService,
  wipeTeam: async () => {
    await goOffline();
    await useIdentityStore.getState().wipe();
    await fileStorage.wipeForNewTeam();
    await accountService.forget();
  },
  addMemberCert: async (bytes) => {
    await chatService.addMemberCert(bytes);
    await useMembersStore.getState().refresh();
  },
  revoke: (peerIdHex) => useMembersStore.getState().revoke(peerIdHex),
  kdf: nativePasswordKdf,
  rng: expoRandomSource,
  nowMs: () => Date.now(),
});

/** On the admin's phone: notes that an account is in use when its phone links the first time. */
export function watchAccountUse(onChange: () => void): () => void {
  return linkService.subscribeLifecycle((event) => {
    if (event.type !== 'established') return;
    if (useIdentityStore.getState().publicState?.status !== 'admin') return;
    void accountService.markSeen(new Set([event.peerIdHex])).then((changed) => {
      if (changed) onChange();
    });
  });
}
