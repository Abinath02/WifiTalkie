package com.abinath.wifitalkie.wtengine.engine.core

enum class EngineErrorReason(val code: String) {
  PERMISSION_RECORD_AUDIO_DENIED("PERMISSION_RECORD_AUDIO_DENIED"),
  START_NOT_ALLOWED("START_NOT_ALLOWED"),
  SERVICE_START_FAILED("SERVICE_START_FAILED")
}
