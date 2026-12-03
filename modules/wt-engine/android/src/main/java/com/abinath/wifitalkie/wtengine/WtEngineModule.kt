package com.abinath.wifitalkie.wtengine

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class WtEngineModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("WtEngine")

    Events("onEngineEvent")

    Function("ping") {
      sendEvent(
        "onEngineEvent",
        mapOf(
          "type" to "ping_ack",
          "message" to "Engine bridge ready",
          "platform" to "android",
          "timestampMs" to System.currentTimeMillis()
        )
      )
      "pong"
    }
  }
}
