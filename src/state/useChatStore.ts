import { create } from 'zustand';

import type { TimelineKey } from '../core/log';
import {
  chatService,
  type ChatError,
  type PublicChatState,
  type PublicTimelineMessage,
} from '../services/chat';

export interface ChatStoreState {
  /** Strictly public chat/SQLite metadata (zero private keys or room keys). */
  chatState: PublicChatState | null;
  selectedRoomId: number;
  messages: PublicTimelineMessage[];
  nextCursor: TimelineKey | null;
  loading: boolean;
  sending: boolean;
  error: ChatError | null;

  refresh: (roomId?: number) => Promise<void>;
  selectRoom: (roomId: number) => Promise<void>;
  loadOlder: () => Promise<void>;
  sendText: (text: string) => Promise<boolean>;
  overrideOwnStreamUnknown: () => Promise<boolean>;
  wipeAll: () => Promise<void>;
  clearError: () => void;
}

const DEFAULT_PAGE_SIZE = 25;

export const useChatStore = create<ChatStoreState>((set, get) => ({
  chatState: null,
  selectedRoomId: 1,
  messages: [],
  nextCursor: null,
  loading: false,
  sending: false,
  error: null,

  clearError: () => set({ error: null }),

  refresh: async (roomIdOverride) => {
    set({ loading: true, error: null });
    const stateRes = await chatService.getState();
    if (!stateRes.ok) {
      set({ loading: false, error: stateRes.error });
      return;
    }

    const availableRooms = stateRes.value.rooms;
    let targetRoom = roomIdOverride ?? get().selectedRoomId;
    if (availableRooms.length > 0 && !availableRooms.includes(targetRoom)) {
      targetRoom = availableRooms[0];
    }

    const pageRes = await chatService.timeline(targetRoom, undefined, DEFAULT_PAGE_SIZE);
    if (!pageRes.ok) {
      set({
        loading: false,
        chatState: stateRes.value,
        selectedRoomId: targetRoom,
        error: pageRes.error,
      });
      return;
    }

    set({
      loading: false,
      chatState: stateRes.value,
      selectedRoomId: targetRoom,
      messages: pageRes.value.messages,
      nextCursor: pageRes.value.nextCursor,
      error: null,
    });
  },

  selectRoom: async (roomId) => {
    set({ selectedRoomId: roomId });
    await get().refresh(roomId);
  },

  loadOlder: async () => {
    const { selectedRoomId, nextCursor, messages, loading } = get();
    if (loading || nextCursor === null) {
      return;
    }
    set({ loading: true, error: null });
    const pageRes = await chatService.timeline(selectedRoomId, nextCursor, DEFAULT_PAGE_SIZE);
    if (!pageRes.ok) {
      set({ loading: false, error: pageRes.error });
      return;
    }
    set({
      loading: false,
      messages: [...messages, ...pageRes.value.messages],
      nextCursor: pageRes.value.nextCursor,
      error: null,
    });
  },

  sendText: async (text) => {
    const { selectedRoomId } = get();
    set({ sending: true, error: null });
    const res = await chatService.sendText(selectedRoomId, text);
    if (!res.ok) {
      set({ sending: false, error: res.error });
      return false;
    }
    set({ sending: false });
    await get().refresh(selectedRoomId);
    return true;
  },

  overrideOwnStreamUnknown: async () => {
    set({ loading: true, error: null });
    const res = await chatService.overrideOwnStreamUnknown();
    if (!res.ok) {
      set({ loading: false, error: res.error });
      return false;
    }
    set({ loading: false, chatState: res.value, error: null });
    return true;
  },

  wipeAll: async () => {
    set({ loading: true, error: null });
    await chatService.wipe();
    set({
      loading: false,
      chatState: null,
      messages: [],
      nextCursor: null,
      error: null,
    });
  },
}));
