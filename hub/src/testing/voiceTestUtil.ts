import { openPacket, RoomKeyring } from '../../../src/core/crypto';
import type { ProtocolPacket } from '../../../src/core/protocol';

export { FloorAction, FloorPriority, PacketFlags, PacketType } from '../../../src/core/protocol';

/** Opens a sealed packet with a room-1 epoch-4 key (no replay check). */
export function openPacketForTest(bytes: Uint8Array, key: Uint8Array): ProtocolPacket | null {
  const ring = new RoomKeyring();
  ring.setKey(1, 4, key);
  const res = openPacket(bytes, ring);
  return res.ok ? res.packet : null;
}
