package com.abinath.wifitalkie.wtengine.engine.core

sealed class EngineEvent {
  abstract val tsMs: Long

  data class StateChanged(
    val state: EngineState,
    val reason: String? = null,
    override val tsMs: Long
  ) : EngineEvent()

  data class ErrorOccurred(
    val code: String,
    val message: String,
    override val tsMs: Long
  ) : EngineEvent()
}
