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
  private var unsubscribeNetEvents: (() -> Unit)? = null

  private fun isDebuggableBuild(): Boolean {
    val appInfo = appContext.reactContext?.applicationInfo ?: return false
    return (appInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
  }

  private fun resolveNetAction(promise: Promise, result: EngineRuntime.NetActionResult) {
    when (result) {
      is EngineRuntime.NetActionResult.Ok -> promise.resolve(mapOf("ok" to true))
      is EngineRuntime.NetActionResult.Err -> promise.resolve(
        mapOf("ok" to false, "reason" to result.reason)
      )
    }
  }

  override fun definition() = ModuleDefinition {
    Name("WtEngine")

    Events("onEngineEvent")

    OnCreate {
      unsubscribeEngineEvents?.invoke()
      unsubscribeEngineEvents = EngineRuntime.addListener { event ->
        emitEngineEvent(event)
      }
      unsubscribeNetEvents?.invoke()
      unsubscribeNetEvents = EngineRuntime.addNetListener { payload ->
        runCatching {
          sendEvent("onEngineEvent", payload)
        }
      }
    }

    OnDestroy {
      unsubscribeEngineEvents?.invoke()
      unsubscribeEngineEvents = null
      unsubscribeNetEvents?.invoke()
      unsubscribeNetEvents = null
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
            "postNotifications" to false,
            "nearbyWifiDevices" to false,
            "localNetwork" to false
          ),
          "batteryOptimizationIgnored" to false,
          "sdkInt" to android.os.Build.VERSION.SDK_INT
        )
      EngineRuntime.getStatus(context)
    }

    Function("getNetSnapshot") {
      EngineRuntime.getNetSnapshot()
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

    AsyncFunction("setLocalIdentity") { params: Map<String, Any?>, promise: Promise ->
      val peerIdHex = params["peerIdHex"] as? String
      val shortIdHex = params["shortIdHex"] as? String
      val teamIdHex = params["teamIdHex"] as? String
      val defaultPriority = (params["defaultPriority"] as? Number)?.toInt() ?: 0
      if (peerIdHex == null || shortIdHex == null || teamIdHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setLocalIdentity(peerIdHex, shortIdHex, teamIdHex, defaultPriority) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("setRoomKey") { params: Map<String, Any?>, promise: Promise ->
      val roomId = (params["roomId"] as? Number)?.toLong()
      val keyEpoch = (params["keyEpoch"] as? Number)?.toInt()
      val keyHex = params["keyHex"] as? String
      if (roomId == null || keyEpoch == null || keyHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setRoomKey(roomId, keyEpoch, keyHex) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("removeRoomKey") { params: Map<String, Any?>, promise: Promise ->
      val roomId = (params["roomId"] as? Number)?.toLong()
      val keyEpoch = (params["keyEpoch"] as? Number)?.toInt()
      if (roomId == null) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      EngineRuntime.removeRoomKey(roomId, keyEpoch) {
        promise.resolve(mapOf("ok" to true))
      }
    }

    AsyncFunction("startDiscovery") { promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "DISCOVERY_START_FAILED"))
        return@AsyncFunction
      }
      EngineRuntime.startDiscovery(context) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("stopDiscovery") { promise: Promise ->
      EngineRuntime.stopDiscovery {
        promise.resolve(mapOf("ok" to true))
      }
    }

    AsyncFunction("devPttDown") { params: Map<String, Any?>, promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to false, "reason" to "DEV_ONLY"))
        return@AsyncFunction
      }
      val roomId = (params["roomId"] as? Number)?.toLong()
      val priority = (params["priority"] as? Number)?.toInt()
      if (roomId == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.devPttDown(roomId, priority) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("devPttUp") { params: Map<String, Any?>, promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to false, "reason" to "DEV_ONLY"))
        return@AsyncFunction
      }
      val roomId = (params["roomId"] as? Number)?.toLong()
      if (roomId == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.devPttUp(roomId) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("devSendFloorTest") { params: Map<String, Any?>, promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to false, "reason" to "DEV_ONLY"))
        return@AsyncFunction
      }
      val roomId = (params["roomId"] as? Number)?.toLong()
      val priority = (params["priority"] as? Number)?.toInt()
      val holdMs = (params["holdMs"] as? Number)?.toLong() ?: 250L
      if (roomId == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.devSendFloorTest(roomId, priority, holdMs) { res ->
        resolveNetAction(promise, res)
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
      if (!isDebuggableBuild()) {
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
