import { useMemo } from 'react';
import { create } from 'zustand';

import { getListenRoom, setListenRoom } from '../services/engine';
import { channelRoomIds, resolveSelectedRoom } from '../ui/components/channelsView';
import { useIdentityStore } from './useIdentityStore';

interface ChannelStore {
  /** Stored listen/talk channel (native prefs, ADR-038); null = not chosen yet. */
  storedRoomId: number | null;
  loaded: boolean;
  load: () => void;
  select: (roomId: number) => Promise<boolean>;
}

export const useChannelStore = create<ChannelStore>((set) => ({
  storedRoomId: null,
  loaded: false,
  load: () => set({ storedRoomId: getListenRoom(), loaded: true }),
  select: async (roomId) => {
    const res = await setListenRoom(roomId);
    if (res.ok) {
      set({ storedRoomId: roomId, loaded: true });
    }
    return res.ok;
  },
}));

/**
 * Rooms this phone holds and the channel it listens/talks on (ADR-038), shared by the Talk
 * panel and the Chat screen. Empty / null without a team.
 */
export function useSelectedChannel(): { roomIds: number[]; roomId: number | null } {
  const publicState = useIdentityStore((s) => s.publicState);
  const storedRoomId = useChannelStore((s) => s.storedRoomId);
  const rooms = publicState !== null && publicState.status !== 'none' ? publicState.rooms : null;
  const roomIds = useMemo(() => (rooms === null ? [] : channelRoomIds(rooms)), [rooms]);
  return { roomIds, roomId: resolveSelectedRoom(roomIds, storedRoomId) };
}
