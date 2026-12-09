package com.abinath.wifitalkie.wtengine

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.provider.Settings
import com.abinath.wifitalkie.wtengine.engine.android.DevCryptoRunner
import com.abinath.wifitalkie.wtengine.engine.android.EngineRuntime
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.EngineEvent
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class WtEngineModule : Module() {
  private var unsubscribeEngineEvents: (() -> Unit)? = null

  override fun definition() = ModuleDefinition {
    Name("WtEngine")

    Events("onEngineEvent")

    OnCreate {
      unsubscribeEngineEvents?.invoke()
      unsubscribeEngineEvents = EngineRuntime.addListener { event ->
        emitEngineEvent(event)
      }
    }

    OnDestroy {
      unsubscribeEngineEvents?.invoke()
      unsubscribeEngineEvents = null
    }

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

    Function("getStatus") {
      val context = appContext.reactContext
        ?: return@Function mapOf(
          "state" to "STOPPED",
          "sinceMs" to System.currentTimeMillis(),
          "permissions" to mapOf(
            "recordAudio" to false,
            "postNotifications" to false
          ),
          "batteryOptimizationIgnored" to false,
          "sdkInt" to android.os.Build.VERSION.SDK_INT
        )
      EngineRuntime.getStatus(context)
    }

    AsyncFunction("start") { options: Map<String, Any?>?, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(
          mapOf(
            "ok" to false,
            "reason" to EngineErrorReason.SERVICE_START_FAILED.code
          )
        )
        return@AsyncFunction
      }
      val title = options?.get("notificationTitle") as? String
      val text = options?.get("notificationText") as? String
      EngineRuntime.requestStart(context, title, text) { result ->
        when (result) {
          is EngineRuntime.StartResult.Success -> {
            promise.resolve(mapOf("ok" to true))
          }
          is EngineRuntime.StartResult.Failure -> {
            promise.resolve(
              mapOf(
                "ok" to false,
                "reason" to result.reason.code
              )
            )
          }
        }
      }
    }

    AsyncFunction("stop") { promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      EngineRuntime.requestStop(context, reason = null) {
        promise.resolve(mapOf("ok" to true))
      }
    }

    Function("openBatterySettings") {
      val starter = appContext.currentActivity ?: appContext.reactContext ?: return@Function false
      val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      try {
        starter.startActivity(intent)
        true
      } catch (_: Throwable) {
        false
      }
    }

    AsyncFunction("devRunCryptoCases") { payload: Map<String, Any?>, promise: Promise ->
      val appInfo = appContext.reactContext?.applicationInfo
      val isDebuggable = appInfo != null && (appInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
      if (!isDebuggable) {
        promise.reject(
          "DEV_ONLY",
          "devRunCryptoCases is available only in debuggable (__DEV__) builds",
          null
        )
        return@AsyncFunction
      }
      try {
        promise.resolve(DevCryptoRunner.run(payload))
      } catch (t: Throwable) {
        promise.reject("DEV_CRYPTO_ERROR", t.message ?: "devRunCryptoCases failed", t)
      }
    }
  }

  private fun emitEngineEvent(event: EngineEvent) {
    val payload: Map<String, Any?> = when (event) {
      is EngineEvent.StateChanged -> buildMap {
        put("type", "state")
        put("state", event.state.name)
        if (event.reason != null) {
          put("reason", event.reason)
        }
        put("tsMs", event.tsMs)
      }
      is EngineEvent.ErrorOccurred -> mapOf(
        "type" to "error",
        "code" to event.code,
        "message" to event.message,
        "tsMs" to event.tsMs
      )
    }
    runCatching {
      sendEvent("onEngineEvent", payload)
    }
  }
}
