import { create } from 'zustand';

import { createLogger } from '../core/logger';
import { chatService, type PublicMember } from '../services/chat';
import { keyDistService } from '../services/linkSyncInstance';

const log = createLogger('state/members');

interface MembersStoreState {
  /** Verified team members (public cert fields only), sorted by peerId. */
  members: PublicMember[];
  /** Lowercase 16-hex short id -> member, for naming a floor holder. */
  byShortId: Record<string, PublicMember>;
  refresh: () => Promise<void>;
  /** Admin-only: revokes a member. Resolves null on success, else a short error message. */
  revoke: (peerIdHex: string) => Promise<string | null>;
}

export function indexByShortId(members: PublicMember[]): Record<string, PublicMember> {
  const out: Record<string, PublicMember> = {};
  for (const m of members) {
    out[m.shortIdHex.toLowerCase()] = m;
  }
  return out;
}

export const useMembersStore = create<MembersStoreState>((set, get) => ({
  members: [],
  byShortId: {},
  refresh: async () => {
    try {
      const res = await chatService.getMembers();
      if (!res.ok) {
        return;
      }
      set({ members: res.value, byShortId: indexByShortId(res.value) });
    } catch (err) {
      // Names are cosmetic: keep the last roster (talker falls back to its short id).
      log.warn('members refresh failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  },
  revoke: async (peerIdHex) => {
    try {
      const res = await chatService.revokeMember(peerIdHex);
      await get().refresh();
      if (!res.ok) {
        return res.error.message;
      }
      if (!res.value) {
        return null; // already revoked
      }
      // ADR-036: the removed phone still holds the old room key, so move everyone to a new one.
      const rotated = await keyDistService.rotateNow();
      return rotated.ok
        ? null
        : `Removed, but the room key was not rotated: ${rotated.error.message}`;
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not remove member';
    }
  },
}));

let unsubscribe: (() => void) | null = null;

/**
 * Keeps the roster fresh: certs arrive with link sync, which also fires timeline notifications.
 * Idempotent; returns a function that stops listening.
 */
export function startMembersAutoRefresh(): () => void {
  if (unsubscribe === null) {
    unsubscribe = chatService.subscribeTimeline(() => {
      void useMembersStore.getState().refresh();
    });
  }
  void useMembersStore.getState().refresh();
  return () => {
    unsubscribe?.();
    unsubscribe = null;
  };
}
