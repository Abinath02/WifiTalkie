export const PROTOCOL_MAGIC = 0x57; // 'W'
export const PROTOCOL_VERSION = 1;

export const UDP_VOICE_FLOOR_PORT = 50005;
export const TCP_CONTROL_PORT = 50015;

export const MAX_UDP_PAYLOAD_BYTES = 1200;
export const SENDER_SHORT_ID_BYTES = 8;

export const COMMON_HEADER_SIZE = 21;
export const VOICE_HEADER_SIZE = 32;
export const AEAD_TAG_SIZE = 16;
export const AEAD_TAG_SIZE_RESERVED = AEAD_TAG_SIZE;
export const MAX_VOICE_PAYLOAD_BYTES = MAX_UDP_PAYLOAD_BYTES - VOICE_HEADER_SIZE; // 1168
export const MAX_SECURE_VOICE_PAYLOAD_BYTES =
  MAX_UDP_PAYLOAD_BYTES - VOICE_HEADER_SIZE - AEAD_TAG_SIZE; // 1152
export const FLOOR_PACKET_SIZE = 29;
export const SECURE_FLOOR_PACKET_SIZE = FLOOR_PACKET_SIZE + AEAD_TAG_SIZE; // 45

export const VOICE_SAMPLE_RATE_HZ = 16000;
export const VOICE_FRAME_DURATION_MS = 20;
export const VOICE_SAMPLES_PER_FRAME = 320;

export const PacketFlags = {
  NONE: 0x00,
  SECURE: 0x01,
  RESERVED_MASK: 0xfe,
} as const;

export const PacketType = {
  VOICE: 1,
  FLOOR: 2,
  RESERVED: 3,
} as const;

export type PacketTypeValue = (typeof PacketType)[keyof typeof PacketType];

export const AudioCodec = {
  OPUS_16KHZ_MONO_20MS: 1,
} as const;

export type AudioCodecValue = (typeof AudioCodec)[keyof typeof AudioCodec];

export const FloorAction = {
  START: 1,
  HEARTBEAT: 2,
  STOP: 3,
} as const;

export type FloorActionValue = (typeof FloorAction)[keyof typeof FloorAction];

export const FloorPriority = {
  NORMAL: 0,
  SUPERVISOR: 1,
  ADMIN: 2,
  EMERGENCY: 3,
} as const;

export type FloorPriorityValue = (typeof FloorPriority)[keyof typeof FloorPriority];
