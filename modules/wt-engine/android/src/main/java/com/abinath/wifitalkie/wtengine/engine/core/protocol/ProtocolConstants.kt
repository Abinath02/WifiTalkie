package com.abinath.wifitalkie.wtengine.engine.core.protocol

object ProtocolConstants {
  const val PROTOCOL_MAGIC: Int = 0x57 // 'W'
  const val PROTOCOL_VERSION: Int = 1

  const val UDP_VOICE_FLOOR_PORT: Int = 50005
  const val TCP_CONTROL_PORT: Int = 50015

  const val MAX_UDP_PAYLOAD_BYTES: Int = 1200
  const val SENDER_SHORT_ID_BYTES: Int = 8

  const val COMMON_HEADER_SIZE: Int = 21
  const val VOICE_HEADER_SIZE: Int = 32
  const val AEAD_TAG_SIZE: Int = 16
  const val MAX_VOICE_PAYLOAD_BYTES: Int = MAX_UDP_PAYLOAD_BYTES - VOICE_HEADER_SIZE // 1168
  const val MAX_SECURE_VOICE_PAYLOAD_BYTES: Int =
    MAX_UDP_PAYLOAD_BYTES - VOICE_HEADER_SIZE - AEAD_TAG_SIZE // 1152
  const val FLOOR_PACKET_SIZE: Int = 29
  const val SECURE_FLOOR_PACKET_SIZE: Int = FLOOR_PACKET_SIZE + AEAD_TAG_SIZE // 45

  const val VOICE_SAMPLE_RATE_HZ: Int = 16000
  const val VOICE_FRAME_DURATION_MS: Int = 20
  const val VOICE_SAMPLES_PER_FRAME: Int = 320
}

object PacketFlags {
  const val NONE: Int = 0x00
  const val SECURE: Int = 0x01
  const val RESERVED_MASK: Int = 0xFE
}

object PacketType {
  const val VOICE: Int = 1
  const val FLOOR: Int = 2
  const val RESERVED: Int = 3
}

object AudioCodec {
  const val OPUS_16KHZ_MONO_20MS: Int = 1
}

object FloorAction {
  const val START: Int = 1
  const val HEARTBEAT: Int = 2
  const val STOP: Int = 3
}

object FloorPriority {
  const val NORMAL: Int = 0
  const val SUPERVISOR: Int = 1
  const val ADMIN: Int = 2
  const val EMERGENCY: Int = 3
}
