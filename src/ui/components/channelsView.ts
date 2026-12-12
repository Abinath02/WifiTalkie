import type { EngineRoomFloorSnapshot } from '../../services/engine';

export interface ChannelChip {
  roomId: number;
  label: string;
  selected: boolean;
  /** Someone (or this phone) is talking on that channel right now. */
  busy: boolean;
}

/** Sorted unique room ids the phone holds keys for. */
export function channelRoomIds(rooms: readonly { roomId: number }[]): number[] {
  return Array.from(new Set(rooms.map((r) => r.roomId))).sort((a, b) => a - b);
}

/**
 * The channel to listen and talk on (ADR-038): the stored choice when this phone still holds
 * that room, else the first channel. Null when there are no rooms yet.
 */
export function resolveSelectedRoom(
  roomIds: readonly number[],
  stored: number | null
): number | null {
  if (roomIds.length === 0) {
    return null;
  }
  return stored !== null && roomIds.includes(stored) ? stored : roomIds[0];
}

/** Settings line: one channel keeps the old "Room key epoch N"; more list each channel. */
export function describeChannelEpochs(rooms: readonly { roomId: number; epoch: number }[]): string {
  const sorted = [...rooms].sort((a, b) => a.roomId - b.roomId);
  if (sorted.length === 0) {
    return 'Room key epoch -';
  }
  if (sorted.length === 1) {
    return `Room key epoch ${sorted[0].epoch}`;
  }
  return `Channels: ${sorted.map((r) => `Ch ${r.roomId} (key ${r.epoch})`).join(', ')}`;
}

export function deriveChannelChips(input: {
  roomIds: readonly number[];
  selected: number | null;
  floors: readonly EngineRoomFloorSnapshot[];
}): ChannelChip[] {
  return input.roomIds.map((roomId) => {
    const status = input.floors.find((f) => f.roomId === roomId)?.status ?? 'IDLE';
    return {
      roomId,
      label: `Ch ${roomId}`,
      selected: roomId === input.selected,
      busy: status === 'RECEIVING' || status === 'TALKING',
    };
  });
}
