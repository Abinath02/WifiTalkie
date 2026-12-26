package com.abinath.wifitalkie.wtengine

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.provider.Settings
import com.abinath.wifitalkie.wtengine.engine.android.DevCryptoRunner
import com.abinath.wifitalkie.wtengine.engine.android.EngineRuntime
import com.abinath.wifitalkie.wtengine.engine.android.NotificationHelper
import com.abinath.wifitalkie.wtengine.engine.android.WifiInfoReader
import com.abinath.wifitalkie.wtengine.engine.android.files.BlobImporter
import com.abinath.wifitalkie.wtengine.engine.core.crypto.Scrypt
import com.abinath.wifitalkie.wtengine.engine.android.safety.ReminderScheduler
import com.abinath.wifitalkie.wtengine.engine.android.safety.SafetyNotifications
import com.abinath.wifitalkie.wtengine.engine.android.audio.BlackboxPlayer
import com.abinath.wifitalkie.wtengine.engine.android.audio.PttFeedbackOptions
import com.abinath.wifitalkie.wtengine.engine.android.audio.PttFeedbackPrefs
import com.abinath.wifitalkie.wtengine.engine.android.audio.RnNoise
import com.abinath.wifitalkie.wtengine.engine.android.audio.VoiceOptions
import com.abinath.wifitalkie.wtengine.engine.android.audio.VoicePrefs
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason
import com.abinath.wifitalkie.wtengine.engine.android.map.MapFiles
import com.abinath.wifitalkie.wtengine.engine.android.map.MapHttp
import com.abinath.wifitalkie.wtengine.engine.android.map.MapPrefs
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BlackboxStore
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BurstDirection
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BurstExport
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.ExportPart
import com.abinath.wifitalkie.wtengine.engine.core.EngineEvent
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.safety.Reminder
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class WtEngineModule : Module() {
  private var unsubscribeEngineEvents: (() -> Unit)? = null
  private var unsubscribeNetEvents: (() -> Unit)? = null
  private var unsubscribeConsoleEvents: (() -> Unit)? = null

  private fun consoleInfoMap(info: EngineRuntime.ConsoleInfo): Map<String, Any?> = mapOf(
    "ip" to info.ip,
    "httpPort" to info.httpPort,
    "httpsPort" to info.httpsPort,
    "pin" to info.pin,
    "fingerprint" to info.fingerprint
  )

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

    Events("onEngineEvent", "onConsoleEvent")

    OnCreate {
      unsubscribeConsoleEvents?.invoke()
      unsubscribeConsoleEvents = EngineRuntime.addConsoleListener { payload ->
        runCatching { sendEvent("onConsoleEvent", payload) }
      }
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
      unsubscribeConsoleEvents?.invoke()
      unsubscribeConsoleEvents = null
    }

    OnActivityEntersForeground { EngineRuntime.onAppOpened() }

    // ---- phone-served web console (ADR-053) ----

    AsyncFunction("startConsole") { params: Map<String, Any?>, promise: Promise ->
      val ctx = appContext.reactContext ?: return@AsyncFunction promise.resolve(
        mapOf("ok" to false, "reason" to "NO_CONTEXT")
      )
      val port = (params["port"] as? Number)?.toInt() ?: 7400
      EngineRuntime.startConsole(ctx, port) { res ->
        res.fold(
          onSuccess = { promise.resolve(mapOf("ok" to true) + consoleInfoMap(it)) },
          onFailure = { promise.resolve(mapOf("ok" to false, "reason" to (it.message ?: "START_FAILED"))) }
        )
      }
    }

    AsyncFunction("stopConsole") { promise: Promise ->
      EngineRuntime.stopConsole { promise.resolve(mapOf("ok" to true)) }
    }

    Function("getConsoleInfo") {
      EngineRuntime.getConsoleInfo()?.let { consoleInfoMap(it) }
    }

    Function("consoleRespond") { params: Map<String, Any?> ->
      val id = (params["id"] as? Number)?.toLong() ?: return@Function false
      val status = (params["status"] as? Number)?.toInt() ?: 500
      val body = params["body"] as? String ?: "{}"
      EngineRuntime.consoleRespond(id, status, body)
      true
    }

    Function("consoleNotify") { params: Map<String, Any?> ->
      (params["topic"] as? String)?.let { EngineRuntime.consoleNotify(it) }
      true
    }

    Function("setConsoleNames") { params: Map<String, Any?> ->
      val raw = params["names"] as? Map<*, *> ?: emptyMap<Any?, Any?>()
      EngineRuntime.setConsoleNames(
        raw.entries.mapNotNull { (k, v) -> if (k is String && v is String) k to v else null }.toMap()
      )
      true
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
      val teamIdHex = params["teamIdHex"] as? String
      val shortIdHex = (params["shortIdHex"] as? String)
        ?: peerIdHex?.takeIf { it.length >= 16 }?.substring(0, 16)
      val defaultPriority = (params["defaultPriority"] as? Number)?.toInt()
        ?: (params["priority"] as? Number)?.toInt()
        ?: 0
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

    AsyncFunction("connectLink") { params: Map<String, Any?>, promise: Promise ->
      val peerIdHex = params["peerIdHex"] as? String
      if (peerIdHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.connectLink(peerIdHex) { res ->
        when (res) {
          is EngineRuntime.ConnectLinkActionResult.Ok ->
            promise.resolve(mapOf("ok" to true, "linkId" to res.linkId))
          is EngineRuntime.ConnectLinkActionResult.Err ->
            promise.resolve(mapOf("ok" to false, "reason" to res.reason))
        }
      }
    }

    // Phone hub bridge (ADR-052): hubs at other sites to dial, and links that are hub links.
    AsyncFunction("setStaticPeers") { params: Map<String, Any?>, promise: Promise ->
      val raw = params["peers"] as? List<*> ?: emptyList<Any?>()
      val peers = raw.mapNotNull { item ->
        val m = item as? Map<*, *> ?: return@mapNotNull null
        val id = m["peerIdHex"] as? String ?: return@mapNotNull null
        val host = m["host"] as? String ?: return@mapNotNull null
        val port = (m["port"] as? Number)?.toInt() ?: return@mapNotNull null
        Triple(id, host, port)
      }
      val count = EngineRuntime.setStaticPeers(peers)
      promise.resolve(mapOf("ok" to true, "count" to count))
    }

    AsyncFunction("setHubLinks") { params: Map<String, Any?>, promise: Promise ->
      val ids = (params["linkIds"] as? List<*>)?.filterIsInstance<String>() ?: emptyList()
      EngineRuntime.setHubLinks(ids) { promise.resolve(mapOf("ok" to true)) }
    }

    AsyncFunction("getHubRelayStats") { promise: Promise ->
      EngineRuntime.hubRelayStats { stats ->
        promise.resolve(
          stats.map { s ->
            mapOf("linkId" to s.linkId, "udpIn" to s.udpIn.toDouble(), "udpOut" to s.udpOut.toDouble())
          }
        )
      }
    }

    AsyncFunction("sendHandshakeFrame") { params: Map<String, Any?>, promise: Promise ->
      val linkId = params["linkId"] as? String
      val frameHex = params["frameHex"] as? String
      if (linkId == null || frameHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.sendHandshakeFrame(linkId, frameHex) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("setSessionKeys") { params: Map<String, Any?>, promise: Promise ->
      val linkId = params["linkId"] as? String
      val role = params["role"] as? String
      val sendKeyHex = params["sendKeyHex"] as? String
      val recvKeyHex = params["recvKeyHex"] as? String
      val peerIdHex = params["peerIdHex"] as? String
      if (linkId == null || role == null || sendKeyHex == null || recvKeyHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setSessionKeys(linkId, role, sendKeyHex, recvKeyHex, peerIdHex) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("sendMessage") { params: Map<String, Any?>, promise: Promise ->
      val linkId = params["linkId"] as? String
      val messageHex = params["messageHex"] as? String
      if (linkId == null || messageHex == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.sendMessage(linkId, messageHex) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("closeLink") { params: Map<String, Any?>, promise: Promise ->
      val linkId = params["linkId"] as? String
      val reason = params["reason"] as? String
      if (linkId == null) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      EngineRuntime.closeLink(linkId, reason) {
        promise.resolve(mapOf("ok" to true))
      }
    }

    AsyncFunction("setPeerAuthenticated") { params: Map<String, Any?>, promise: Promise ->
      val peerIdHex = params["peerIdHex"] as? String
      val authenticated = params["authenticated"] as? Boolean
      if (peerIdHex == null || authenticated == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setPeerAuthenticated(peerIdHex, authenticated) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("devStartSyntheticVoice") { params: Map<String, Any?>, promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to false, "reason" to "DEV_ONLY"))
        return@AsyncFunction
      }
      val roomId = (params["roomId"] as? Number)?.toLong()
      if (roomId == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.devStartSyntheticVoice(roomId) { res ->
        resolveNetAction(promise, res)
      }
    }

    AsyncFunction("devStopSyntheticVoice") { params: Map<String, Any?>, promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      val roomId = (params["roomId"] as? Number)?.toLong()
      if (roomId == null) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      EngineRuntime.devStopSyntheticVoice(roomId) {
        promise.resolve(mapOf("ok" to true))
      }
    }

    AsyncFunction("devResetVoiceRxStats") { promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(mapOf("ok" to true))
        return@AsyncFunction
      }
      EngineRuntime.devResetVoiceRxStats {
        promise.resolve(mapOf("ok" to true))
      }
    }

    AsyncFunction("devResourceSnapshot") { promise: Promise ->
      if (!isDebuggableBuild()) {
        promise.resolve(
          mapOf(
            "totalFds" to 0,
            "fdsByType" to emptyMap<String, Int>(),
            "totalThreads" to 0,
            "threadsByPrefix" to emptyMap<String, Int>()
          )
        )
        return@AsyncFunction
      }
      promise.resolve(EngineRuntime.devResourceSnapshot())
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
      val delayMs = (params["delayMs"] as? Number)?.toLong() ?: 0L
      val holdMs = (params["holdMs"] as? Number)?.toLong() ?: 0L
      EngineRuntime.devPttDown(roomId, priority, delayMs, holdMs) { res ->
        resolveNetAction(promise, res)
      }
    }

    // PTT cue options (ADR-033): stored natively, read by the native cue player.
    Function("getPttFeedbackOptions") {
      val context = appContext.reactContext
        ?: return@Function PttFeedbackPrefs.toMap(PttFeedbackOptions())
      PttFeedbackPrefs.toMap(PttFeedbackPrefs.get(context))
    }

    AsyncFunction("setPttFeedbackOptions") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(PttFeedbackPrefs.toMap(PttFeedbackOptions()))
        return@AsyncFunction
      }
      val current = PttFeedbackPrefs.get(context)
      val next = PttFeedbackOptions(
        tones = (params["tones"] as? Boolean) ?: current.tones,
        haptics = (params["haptics"] as? Boolean) ?: current.haptics,
        overBeep = (params["overBeep"] as? Boolean) ?: current.overBeep
      )
      PttFeedbackPrefs.set(context, next)
      promise.resolve(PttFeedbackPrefs.toMap(next))
    }

    // Voice processing (ADR-047): RNNoise noise suppression, silence trim, hands-free VOX.
    Function("getVoiceOptions") {
      val context = appContext.reactContext
        ?: return@Function VoicePrefs.toMap(VoiceOptions(), RnNoise.ready)
      VoicePrefs.toMap(VoicePrefs.get(context), RnNoise.ready)
    }

    AsyncFunction("setVoiceOptions") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(VoicePrefs.toMap(VoiceOptions(), RnNoise.ready))
        return@AsyncFunction
      }
      val current = VoicePrefs.get(context)
      val next = VoiceOptions(
        noiseSuppression = (params["noiseSuppression"] as? Boolean) ?: current.noiseSuppression,
        silenceTrim = (params["silenceTrim"] as? Boolean) ?: current.silenceTrim,
        vox = (params["vox"] as? Boolean) ?: current.vox
      )
      EngineRuntime.setVoiceOptions(context, next)
      promise.resolve(VoicePrefs.toMap(next, RnNoise.ready))
    }

    // File transfer (ADR-044): content-addressed blob store, import, share.
    AsyncFunction("blobStat") { hash: String ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("state" to "missing", "size" to 0)
      val store = BlobImporter.store(context)
      val st = store.stat(hash)
      mapOf(
        "state" to st.state,
        "size" to st.size,
        "uri" to if (st.state == "complete") "file://" + store.completeFile(hash)!!.absolutePath else null
      )
    }

    AsyncFunction("blobRead") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false)
      val hash = params["hash"] as? String
      val offset = (params["offset"] as? Number)?.toLong()
      val length = (params["length"] as? Number)?.toInt()
      if (hash == null || offset == null || length == null) return@AsyncFunction mapOf("ok" to false)
      val bytes = BlobImporter.store(context).read(hash, offset, length)
        ?: return@AsyncFunction mapOf("ok" to false)
      mapOf("ok" to true, "hex" to ProtocolHelpers.bytesToHex(bytes))
    }

    AsyncFunction("blobBegin") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val hash = params["hash"] as? String ?: return@AsyncFunction false
      val size = (params["size"] as? Number)?.toLong() ?: return@AsyncFunction false
      BlobImporter.store(context).begin(hash, size)
    }

    AsyncFunction("blobWrite") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val hash = params["hash"] as? String ?: return@AsyncFunction false
      val offset = (params["offset"] as? Number)?.toLong() ?: return@AsyncFunction false
      val hex = params["hex"] as? String ?: return@AsyncFunction false
      val bytes = runCatching { ProtocolHelpers.hexToBytes(hex) }.getOrNull()
        ?: return@AsyncFunction false
      BlobImporter.store(context).write(hash, offset, bytes)
    }

    AsyncFunction("blobFinish") { hash: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      BlobImporter.store(context).finish(hash)
    }

    AsyncFunction("blobList") {
      val context = appContext.reactContext ?: return@AsyncFunction null
      BlobImporter.store(context).list().map {
        mapOf("hash" to it.hash, "size" to it.size, "atMs" to it.atMs, "complete" to it.complete)
      }
    }

    AsyncFunction("blobRemove") { hash: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      BlobImporter.store(context).remove(hash)
    }

    AsyncFunction("blobClear") {
      val context = appContext.reactContext ?: return@AsyncFunction 0
      BlobImporter.clear(context)
    }

    AsyncFunction("blobImportImage") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val uri = params["uri"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      val maxEdge = (params["maxEdge"] as? Number)?.toInt() ?: 1600
      val quality = (params["quality"] as? Number)?.toInt() ?: 80
      runCatching { BlobImporter.importImage(context, Uri.parse(uri), maxEdge, quality) }
        .getOrElse { e -> BlobImporter.importThrew(e) }
    }

    AsyncFunction("blobImportFile") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val uri = params["uri"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      runCatching { BlobImporter.importFile(context, Uri.parse(uri)) }
        .getOrElse { e -> BlobImporter.importThrew(e) }
    }

    AsyncFunction("blobShare") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val hash = params["hash"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      val mime = params["mime"] as? String ?: "application/octet-stream"
      val name = params["name"] as? String ?: "file"
      runCatching { BlobImporter.share(context, hash, mime, name) }
        .getOrElse { mapOf("ok" to false, "reason" to "SHARE_FAILED") }
    }

    // Blackbox recording (ADR-045): talk bursts kept as Opus packets in app-private storage.
    Function("getBlackboxEnabled") {
      val context = appContext.reactContext ?: return@Function false
      EngineRuntime.isBlackboxEnabled(context)
    }

    AsyncFunction("setBlackboxEnabled") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val enabled = params["enabled"] as? Boolean ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      EngineRuntime.setBlackboxEnabled(context, enabled)
      mapOf("ok" to true)
    }

    AsyncFunction("blackboxList") {
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      runCatching {
        val store = EngineRuntime.blackboxStore(context)
        mapOf(
          "ok" to true,
          "totalBytes" to store.totalBytes().toDouble(),
          "maxBytes" to BlackboxStore.MAX_TOTAL_BYTES.toDouble(),
          "bursts" to store.list().map { b ->
            mapOf(
              "id" to b.id,
              "direction" to (if (b.direction == BurstDirection.TX) "tx" else "rx"),
              "roomId" to b.roomId.toDouble(),
              "talkerShortIdHex" to b.talkerShortIdHex,
              "startMs" to b.startWallMs.toDouble(),
              "durationMs" to b.durationMs.toDouble(),
              "bytes" to b.bytes.toDouble()
            )
          }
        )
      }.getOrElse { mapOf("ok" to false, "reason" to "LIST_FAILED") }
    }

    AsyncFunction("blackboxPlay") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val id = params["id"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      val packets = EngineRuntime.blackboxStore(context).read(id)
      if (packets.isNullOrEmpty()) return@AsyncFunction mapOf("ok" to false, "reason" to "NOT_FOUND")
      BlackboxPlayer.play(id, packets)
      mapOf("ok" to true)
    }

    Function("blackboxStop") {
      BlackboxPlayer.stop()
      true
    }

    Function("blackboxPlaybackState") {
      mapOf(
        "playingId" to BlackboxPlayer.playingId,
        "positionMs" to BlackboxPlayer.positionMs.toDouble(),
        "durationMs" to BlackboxPlayer.durationMs.toDouble()
      )
    }

    // One Ogg Opus file of the chosen recordings, in the given order (ADR-075).
    AsyncFunction("blackboxShare") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val parts = (params["parts"] as? List<*>).orEmpty().mapNotNull {
        val m = it as? Map<*, *>
        ExportPart(m?.get("id") as? String ?: return@mapNotNull null, m["label"] as? String ?: "")
      }
      val name = params["name"] as? String ?: "recording.ogg"
      if (parts.isEmpty()) return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      runCatching {
        val store = EngineRuntime.blackboxStore(context)
        BlobImporter.shareCopy(context, "audio/ogg", name) { file ->
          file.outputStream().buffered().use { BurstExport.write(parts, store::read, it) }
        }
      }.getOrElse { mapOf("ok" to false, "reason" to "SHARE_FAILED") }
    }

    AsyncFunction("blackboxDelete") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val id = params["id"] as? String
      val store = EngineRuntime.blackboxStore(context)
      if (id == null) {
        BlackboxPlayer.stop()
        BlobImporter.clearShareCopy(context)
        return@AsyncFunction mapOf("ok" to true, "deleted" to store.deleteAll())
      }
      if (BlackboxPlayer.playingId == id) BlackboxPlayer.stop()
      val deleted = store.delete(id)
      mapOf("ok" to deleted, "deleted" to (if (deleted) 1 else 0))
    }

    // Offline map (ADR-046): imported .mbtiles/.pmtiles files and map choices.
    // mapInit caps MapLibre's HTTP client; JS calls it at start, before any map is shown.
    Function("mapInit") {
      val context = appContext.reactContext ?: return@Function false
      MapHttp.install(context)
      true
    }

    // Whether the phone's Location setting is on (no permission needed to ask).
    Function("isLocationEnabled") {
      val context = appContext.reactContext ?: return@Function false
      val lm = context.getSystemService(android.content.Context.LOCATION_SERVICE) as? android.location.LocationManager
        ?: return@Function false
      androidx.core.location.LocationManagerCompat.isLocationEnabled(lm)
    }

    Function("getMapPrefs") {
      val context = appContext.reactContext ?: return@Function mapOf("shareLocation" to false, "baseMap" to "online")
      MapPrefs.toMap(context)
    }

    Function("setMapPrefs") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@Function false
      MapPrefs.set(context, params["shareLocation"] as? Boolean, (params["baseMap"] as? String)?.take(32))
      true
    }

    AsyncFunction("mapImportFile") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val uri = params["uri"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      MapFiles.import(context, Uri.parse(uri))
    }

    AsyncFunction("mapListFiles") {
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      runCatching { mapOf("ok" to true, "files" to MapFiles.list(context)) }
        .getOrElse { e -> mapOf("ok" to false, "reason" to "LIST_FAILED:${e.javaClass.simpleName}") }
    }

    AsyncFunction("mapDeleteFile") { params: Map<String, Any?> ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("ok" to false, "reason" to "NO_CONTEXT")
      val id = params["id"] as? String ?: return@AsyncFunction mapOf("ok" to false, "reason" to "INVALID_PARAMS")
      mapOf("ok" to MapFiles.delete(context, id))
    }

    // HUD Wi-Fi facts (ADR-043): RSSI, frequency, link speed. No SSID.
    Function("getWifiInfo") {
      val context = appContext.reactContext ?: return@Function mapOf("connected" to false)
      WifiInfoReader.read(context)
    }

    // Man-down alarm (ADR-042): stored natively, runs while the engine is online.
    Function("getManDownEnabled") {
      val context = appContext.reactContext ?: return@Function false
      EngineRuntime.getManDownEnabled(context)
    }

    AsyncFunction("setManDownEnabled") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val enabled = params["enabled"] as? Boolean
      if (context == null || enabled == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setManDownEnabled(context, enabled)
      promise.resolve(mapOf("ok" to true))
    }

    Function("safetyImOk") {
      val context = appContext.reactContext ?: return@Function false
      EngineRuntime.safetyImOk(context)
      true
    }

    // Teammate SOS alarm (ADR-042). Title/text are public SOS data (name, reason, channel).
    AsyncFunction("postSosAlarm") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val key = (params["key"] as? Number)?.toInt()
      val title = params["title"] as? String
      val text = params["text"] as? String
      if (context == null || key == null || title == null || text == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      val posted = SafetyNotifications.postSos(context, key, title.take(80), text.take(300))
      promise.resolve(if (posted) mapOf("ok" to true) else mapOf("ok" to false, "reason" to "NOTIFICATIONS_OFF"))
    }

    // "Everybody out" (ADR-071). Title and text are chat content: never log them.
    AsyncFunction("postEvacuationAlarm") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val title = params["title"] as? String
      val text = params["text"] as? String
      if (context == null || title == null || text == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      val posted = SafetyNotifications.postEvacuation(context, title.take(100), text.take(300))
      promise.resolve(if (posted) mapOf("ok" to true) else mapOf("ok" to false, "reason" to "NOTIFICATIONS_OFF"))
    }

    Function("cancelEvacuationAlarm") {
      val context = appContext.reactContext ?: return@Function false
      SafetyNotifications.cancelEvacuation(context)
      true
    }

    Function("cancelSosAlarm") { key: Int ->
      val context = appContext.reactContext ?: return@Function false
      SafetyNotifications.cancelSos(context, key)
      true
    }

    // Battery saver (ADR-041): stored natively, applied at once when online.
    // Runs on Expo's background queue. Its arguments and result are secret: never log them.
    AsyncFunction("derivePasswordKey") { params: Map<String, Any?> ->
      val password = (params["passwordHex"] as? String)
        ?.let { runCatching { ProtocolHelpers.hexToBytes(it) }.getOrNull() }
        ?: return@AsyncFunction null
      val salt = (params["saltHex"] as? String)
        ?.let { runCatching { ProtocolHelpers.hexToBytes(it) }.getOrNull() }
        ?: return@AsyncFunction null
      val log2N = (params["log2N"] as? Number)?.toInt() ?: return@AsyncFunction null
      val r = (params["r"] as? Number)?.toInt() ?: return@AsyncFunction null
      val p = (params["p"] as? Number)?.toInt() ?: return@AsyncFunction null
      Scrypt.derive(password, salt, log2N, r, p, 32)?.let { ProtocolHelpers.bytesToHex(it) }
    }

    Function("getPowerSaver") {
      val context = appContext.reactContext ?: return@Function false
      EngineRuntime.getPowerSaver(context)
    }

    AsyncFunction("setPowerSaver") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val enabled = params["enabled"] as? Boolean
      if (context == null || enabled == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setPowerSaver(context, enabled)
      promise.resolve(mapOf("ok" to true, "wifiLockHeld" to EngineRuntime.isWifiLockHeld()))
    }

    // Background chat alerts (ADR-041). Text is chat content, never key material.
    AsyncFunction("postMessageNotification") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val key = (params["key"] as? Number)?.toInt()
      val title = params["title"] as? String
      val text = params["text"] as? String
      if (context == null || key == null || title == null || text == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      val posted = NotificationHelper.postMessage(context, key, title.take(80), text.take(400))
      promise.resolve(if (posted) mapOf("ok" to true) else mapOf("ok" to false, "reason" to "NOTIFICATIONS_OFF"))
    }

    // Due-back reminders (ADR-063). Replaces the whole list. Text is chat content.
    AsyncFunction("setReminders") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      val items = params["items"] as? List<*>
      if (context == null || items == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      val list = items.mapNotNull { item ->
        val m = item as? Map<*, *> ?: return@mapNotNull null
        val id = m["id"] as? String ?: return@mapNotNull null
        val atMs = (m["atMs"] as? Number)?.toLong() ?: return@mapNotNull null
        val title = m["title"] as? String ?: return@mapNotNull null
        val text = m["text"] as? String ?: return@mapNotNull null
        Reminder(id.take(64), atMs, title.take(80), text.take(400))
      }
      ReminderScheduler.set(context, list)
      promise.resolve(mapOf("ok" to true))
    }

    Function("cancelMessageNotifications") {
      val context = appContext.reactContext ?: return@Function false
      NotificationHelper.cancelMessages(context)
      true
    }

    // Listen/talk channel (ADR-038): stored natively, applied by the engine.
    Function("getListenRoom") {
      val context = appContext.reactContext ?: return@Function null
      EngineRuntime.getListenRoom(context)?.toDouble()
    }

    AsyncFunction("setListenRoom") { params: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(mapOf("ok" to false, "reason" to "NO_CONTEXT"))
        return@AsyncFunction
      }
      val raw = params["roomId"]
      val roomId = (raw as? Number)?.toLong()
      if (raw != null && (roomId == null || roomId < 0L || roomId > 0xFFFF_FFFFL)) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.setListenRoom(context, roomId)
      promise.resolve(mapOf("ok" to true))
    }

    // User PTT (not DEV-gated). Audio itself never crosses the bridge; only press/release does.
    AsyncFunction("pttDown") { params: Map<String, Any?>, promise: Promise ->
      val roomId = (params["roomId"] as? Number)?.toLong()
      val priority = (params["priority"] as? Number)?.toInt()
      if (roomId == null || roomId < 0L || roomId > 0xFFFF_FFFFL) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.pttDown(roomId, priority) { res -> resolveNetAction(promise, res) }
    }

    AsyncFunction("pttUp") { params: Map<String, Any?>, promise: Promise ->
      val roomId = (params["roomId"] as? Number)?.toLong()
      if (roomId == null || roomId < 0L || roomId > 0xFFFF_FFFFL) {
        promise.resolve(mapOf("ok" to false, "reason" to "INVALID_PARAMS"))
        return@AsyncFunction
      }
      EngineRuntime.pttUp(roomId) { res -> resolveNetAction(promise, res) }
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
