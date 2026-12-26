package com.abinath.wifitalkie.wtengine.engine.android

import android.app.ForegroundServiceStartNotAllowedException
import android.content.Context
import android.content.Intent
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.abinath.wifitalkie.wtengine.engine.android.audio.AudioPipeline
import com.abinath.wifitalkie.wtengine.engine.android.files.BlobImporter
import com.abinath.wifitalkie.wtengine.engine.android.floor.PrefsFloorSeqStore
import com.abinath.wifitalkie.wtengine.engine.android.audio.CuePlayer
import com.abinath.wifitalkie.wtengine.engine.android.audio.BlackboxPlayer
import com.abinath.wifitalkie.wtengine.engine.android.audio.BlackboxPrefs
import com.abinath.wifitalkie.wtengine.engine.android.audio.ListenRoomPrefs
import com.abinath.wifitalkie.wtengine.engine.android.audio.RnNoise
import com.abinath.wifitalkie.wtengine.engine.android.audio.VoiceOptions
import com.abinath.wifitalkie.wtengine.engine.android.audio.VoicePrefs
import com.abinath.wifitalkie.wtengine.engine.android.audio.VoxHooks
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BlackboxStore
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BurstDirection
import com.abinath.wifitalkie.wtengine.engine.android.safety.ManDownMonitor
import com.abinath.wifitalkie.wtengine.engine.android.safety.SafetyNotifications
import com.abinath.wifitalkie.wtengine.engine.android.safety.SafetyPrefs
import com.abinath.wifitalkie.wtengine.engine.core.audio.FloorCue
import com.abinath.wifitalkie.wtengine.engine.core.audio.FloorCueTracker
import com.abinath.wifitalkie.wtengine.engine.core.audio.ListenRoomFilter
import com.abinath.wifitalkie.wtengine.engine.android.net.EventThrottler
import com.abinath.wifitalkie.wtengine.engine.android.net.NsdAdapter
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpConnectResult
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpLinkActionResult
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpLinkManager
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpLinkPolicy
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpManagerEvent
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.android.net.TickScheduler
import com.abinath.wifitalkie.wtengine.engine.android.net.UdpAdapter
import com.abinath.wifitalkie.wtengine.engine.android.net.WifiNetworkBinder
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.EngineEvent
import com.abinath.wifitalkie.wtengine.engine.core.EngineState
import com.abinath.wifitalkie.wtengine.engine.core.EngineStateMachine
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorState
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorStatus
import com.abinath.wifitalkie.wtengine.engine.core.net.AbsoluteVoiceScheduler
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryCodec
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineCore
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineRandom
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSink
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSinkEvent
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.core.net.HubRelay
import com.abinath.wifitalkie.wtengine.engine.core.net.PeerEntry
import com.abinath.wifitalkie.wtengine.engine.core.net.VoiceRxAccountingSnapshot
import com.abinath.wifitalkie.wtengine.engine.core.net.VoiceRxSenderStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.core.net.VoiceTxStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.core.net.VoiceTxStatsTracker
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.android.console.ConsoleServer
import com.abinath.wifitalkie.wtengine.engine.core.console.ConsoleVoice
import com.abinath.wifitalkie.wtengine.engine.core.console.SelfCert
import com.abinath.wifitalkie.wtengine.engine.core.console.WsConnection
import java.io.File
import java.net.InetAddress
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

object EngineRuntime {
  private const val START_TIMEOUT_MS = 5_000L
  private const val ENGINE_THREAD_NAME = "wt-engine"
  private const val STATS_THROTTLE_MS = 500L // at most 2/sec
  private const val PEERS_THROTTLE_MS = 250L
  private const val SYNTHETIC_VOICE_INTERVAL_MS = 20L
  private const val SYNTHETIC_VOICE_PAYLOAD_BYTES = 60
  private const val DEV_TIMED_PTT_MAX_MS = 60_000L

  sealed class StartResult {
    data object Success : StartResult()
    data class Failure(val reason: EngineErrorReason) : StartResult()
  }

  sealed class NetActionResult {
    data object Ok : NetActionResult()
    data class Err(val reason: String) : NetActionResult()
  }

  sealed class ConnectLinkActionResult {
    data class Ok(val linkId: String) : ConnectLinkActionResult()
    data class Err(val reason: String) : ConnectLinkActionResult()
  }

  private data class LocalIdentityConfig(
    val peerId: ByteArray,
    val shortId: ByteArray,
    val teamId: ByteArray,
    val defaultPriority: Int
  )

  private val guard = Any()
  private val externalListeners = CopyOnWriteArrayList<(EngineEvent) -> Unit>()
  private val netListeners = CopyOnWriteArrayList<(Map<String, Any?>) -> Unit>()

  private var stateMachine: EngineStateMachine? = null
  private var lockManager: LockManager? = null
  /** Hands-free talk is on, but the app was swiped away (ADR-072); engine thread only. */
  private var handsFreePaused = false
  /** Man-down monitor (ADR-042); engine thread only. */
  private var manDownMonitor: ManDownMonitor? = null
  private var engineThread: HandlerThread? = null
  private var engineHandler: Handler? = null
  private var activeService: EngineService? = null
  private var startTimeoutRunnable: Runnable? = null

  private val pendingStartCallbacks = mutableListOf<(StartResult) -> Unit>()
  private val pendingStopCallbacks = mutableListOf<() -> Unit>()

  // Public local identity metadata (no secret keys); survives start/stop while process lives.
  @Volatile
  private var localIdentity: LocalIdentityConfig? = null

  // Active network runtime (owned exclusively by the wt-engine HandlerThread while RUNNING).
  private val secureRandom = SecureRandom()
  private val monoClock = EngineClock { SystemClock.elapsedRealtime() }
  private val engineRandom = EngineRandom { n -> ByteArray(n).also { secureRandom.nextBytes(it) } }
  private val netActive = AtomicBoolean(false)

  private var engineCore: EngineCore? = null
  private var udpAdapter: UdpAdapter? = null
  private var tcpLinkManager: TcpLinkManager? = null
  private var nsdAdapter: NsdAdapter? = null
  private var tickScheduler: TickScheduler? = null
  /** Phone hub bridge (ADR-052): tunnels voice/floor on hub links. Engine thread only. */
  private var hubRelay: HubRelay? = null
  /**
   * Hubs at other sites this phone dials (peerId -> host/port), set from JS. Kept across network
   * restarts; read on the engine thread.
   */
  @Volatile private var staticPeers: Map<String, Pair<String, Int>> = emptyMap()

  // Phone-served web console (ADR-053). Engine thread owns these; the server runs its own threads.
  private var consoleServer: ConsoleServer? = null
  private var consoleVoice: ConsoleVoice? = null
  private var consoleTick: Runnable? = null
  private var consolePort: Int = 0
  /** The console stays wanted across Wi-Fi changes (restarted on the new address, same PIN). */
  private var consolePin: String? = null
  @Volatile private var consoleInfo: ConsoleInfo? = null
  /** Teammate names by short id (public), for "busy: Cmdr-1" notices. Set from JS. */
  @Volatile private var consoleNames: Map<String, String> = emptyMap()
  private val consoleRequests = ConcurrentHashMap<Long, (Int, String) -> Unit>()
  private val consoleRequestSeq = AtomicLong(0)
  private val consoleListeners = CopyOnWriteArrayList<(Map<String, Any?>) -> Unit>()
  private val consoleAssetCache = ConcurrentHashMap<String, ByteArray>()

  /** Where the console is served. The PIN is only handed out by [getConsoleInfo], never in events. */
  data class ConsoleInfo(
    val ip: String,
    val httpPort: Int,
    val httpsPort: Int?,
    val pin: String,
    val fingerprint: String?
  )
  private var activeWifiNetwork: Network? = null
  private var unregisterWifiCallback: (() -> Unit)? = null
  private var boundAddress: String? = null
  private var discoveryDesired: Boolean = false
  private var statsThrottler = EventThrottler(STATS_THROTTLE_MS)
  private var peersThrottler = EventThrottler(PEERS_THROTTLE_MS)
  private var peersTrailingPending = false
  private val syntheticVoiceRunnables = LinkedHashMap<Long, Runnable>()
  private var syntheticVoiceCounter: Long = 0L
  private val voiceTxStats = VoiceTxStatsTracker()
  // Step 5d: real mic -> Opus -> VOICE and VOICE -> jitter -> Opus -> speaker (engine thread owned).
  private var audioPipeline: AudioPipeline? = null
  // PTT cues (ADR-031): engine thread only.
  private val floorCues = FloorCueTracker()
  private var cuePlayer: CuePlayer? = null

  // Blackbox recording (ADR-045). Engine thread records; the store is synchronized for the UI.
  @Volatile private var blackboxOn = false
  @Volatile private var blackboxStoreRef: BlackboxStore? = null
  private val blackboxTxSeq = HashMap<Long, Long>()
  // Channel this phone plays (ADR-038); null = every room. Written from any thread.
  @Volatile private var listenRoomId: Long? = null

  @Volatile
  private var latestNetSnapshot: Map<String, Any?> = emptyNetSnapshot()

  fun addListener(listener: (EngineEvent) -> Unit): () -> Unit {
    externalListeners.add(listener)
    return { externalListeners.remove(listener) }
  }

  fun addNetListener(listener: (Map<String, Any?>) -> Unit): () -> Unit {
    netListeners.add(listener)
    return { netListeners.remove(listener) }
  }

  fun getStatus(context: Context): Map<String, Any?> {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)
    val snap = sm.snapshot()
    return mapOf(
      "state" to snap.state.name,
      "sinceMs" to snap.sinceMs,
      "permissions" to mapOf(
        "recordAudio" to PermissionChecks.hasRecordAudio(appContext),
        "postNotifications" to PermissionChecks.hasPostNotifications(appContext),
        "nearbyWifiDevices" to PermissionChecks.hasNearbyWifiDevices(appContext),
        "localNetwork" to PermissionChecks.hasLocalNetwork(appContext)
      ),
      "batteryOptimizationIgnored" to PermissionChecks.isIgnoringBatteryOptimizations(appContext),
      "sdkInt" to PermissionChecks.sdkInt()
    )
  }

  fun getNetSnapshot(): Map<String, Any?> = latestNetSnapshot

  fun setLocalIdentity(
    peerIdHex: String,
    shortIdHex: String,
    teamIdHex: String,
    defaultPriority: Int,
    onComplete: (NetActionResult) -> Unit
  ) {
    val peerId = decodeFixedHex(peerIdHex, DiscoveryCodec.PEER_ID_BYTES)
      ?: return onComplete(NetActionResult.Err("INVALID_PEER_ID"))
    val shortId = decodeFixedHex(shortIdHex, ProtocolConstants.SENDER_SHORT_ID_BYTES)
      ?: return onComplete(NetActionResult.Err("INVALID_SHORT_ID"))
    val teamId = decodeFixedHex(teamIdHex, DiscoveryCodec.TEAM_ID_BYTES)
      ?: return onComplete(NetActionResult.Err("INVALID_TEAM_ID"))
    if (defaultPriority !in FloorPriority.NORMAL..FloorPriority.EMERGENCY) {
      return onComplete(NetActionResult.Err("INVALID_PRIORITY"))
    }

    val config = LocalIdentityConfig(
      peerId = peerId,
      shortId = shortId,
      teamId = teamId,
      defaultPriority = defaultPriority
    )
    localIdentity = config

    val handler = synchronized(guard) { engineHandler }
    if (handler != null && netActive.get()) {
      handler.post {
        engineCore?.setLocalIdentity(
          peerId = config.peerId,
          shortId = config.shortId,
          defaultPriority = config.defaultPriority,
          teamId = config.teamId
        )
        refreshNetSnapshotOnEngineThread()
        onComplete(NetActionResult.Ok)
      }
    } else {
      onComplete(NetActionResult.Ok)
    }
  }

  fun setRoomKey(
    roomId: Long,
    keyEpoch: Int,
    keyHex: String,
    onComplete: (NetActionResult) -> Unit
  ) {
    if (roomId !in 0L..0xFFFFFFFFL) {
      return onComplete(NetActionResult.Err("INVALID_ROOM_ID"))
    }
    if (keyEpoch !in 0..0xFF) {
      return onComplete(NetActionResult.Err("INVALID_KEY_EPOCH"))
    }
    val keyBytes = decodeFixedHex(keyHex, 32)
      ?: return onComplete(NetActionResult.Err("INVALID_KEY_HEX"))

    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      keyBytes.fill(0)
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }

    handler.post {
      try {
        val core = engineCore
        if (core == null || !netActive.get()) {
          onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        } else {
          core.setRoomKey(roomId, keyEpoch, keyBytes)
          refreshNetSnapshotOnEngineThread()
          onComplete(NetActionResult.Ok)
        }
      } catch (_: Throwable) {
        onComplete(NetActionResult.Err("SET_ROOM_KEY_FAILED"))
      } finally {
        keyBytes.fill(0)
      }
    }
  }

  fun removeRoomKey(
    roomId: Long,
    keyEpoch: Int?,
    onComplete: () -> Unit
  ) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete()
      return
    }
    handler.post {
      runCatching {
        engineCore?.removeRoomKey(roomId, keyEpoch)
        refreshNetSnapshotOnEngineThread()
      }
      onComplete()
    }
  }

  fun startDiscovery(context: Context, onComplete: (NetActionResult) -> Unit) {
    val appContext = context.applicationContext
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    val missingPerm = PermissionChecks.missingDiscoveryPermissionReason(appContext)
    if (missingPerm != null) {
      ensureStateMachine(appContext).emitError(
        missingPerm,
        "Discovery permission is required before starting NSD"
      )
      return onComplete(NetActionResult.Err(missingPerm))
    }
    val id = localIdentity ?: return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))

    handler.post {
      val nsd = nsdAdapter
      val udp = udpAdapter
      val tcp = tcpLinkManager
      if (!netActive.get() || nsd == null || udp == null || tcp == null) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      if (nsd.isActive()) {
        onComplete(NetActionResult.Ok)
        return@post
      }
      val record = DiscoveryCodec.build(
        peerId = id.peerId,
        teamId = id.teamId,
        udpPort = udp.localPort().takeIf { it > 0 } ?: ProtocolConstants.UDP_VOICE_FLOOR_PORT,
        tcpPort = tcp.localPort().takeIf { it > 0 } ?: ProtocolConstants.TCP_CONTROL_PORT
      )
      val instanceName = DiscoveryCodec.generateInstanceName(engineRandom)
      val started = nsd.start(record, instanceName)
      if (started) {
        discoveryDesired = true
      }
      refreshNetSnapshotOnEngineThread()
      if (started) {
        onComplete(NetActionResult.Ok)
      } else {
        onComplete(NetActionResult.Err("DISCOVERY_START_FAILED"))
      }
    }
  }

  fun stopDiscovery(onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      discoveryDesired = false
      onComplete()
      return
    }
    handler.post {
      runCatching {
        discoveryDesired = false
        nsdAdapter?.stop()
        refreshNetSnapshotOnEngineThread()
      }
      onComplete()
    }
  }

  /**
   * Hubs at other sites this phone may dial (ADR-052). Each entry is `peerIdHex@host:port`
   * already parsed by JS; invalid entries are skipped. Replaces the previous list.
   */
  fun setStaticPeers(peers: List<Triple<String, String, Int>>): Int {
    val next = LinkedHashMap<String, Pair<String, Int>>()
    for ((id, host, port) in peers.take(HubRelay.MAX_HUB_LINKS)) {
      val normalized = id.lowercase()
      if (!DiscoveryCodec.isLowercaseHex(normalized, DiscoveryCodec.PEER_ID_HEX_LEN)) continue
      if (host.isBlank() || host.length > 253 || port !in 1..65535) continue
      next[normalized] = host to port
    }
    staticPeers = next
    return next.size
  }

  /** Links that said hello on the hub channel (from JS); tunnelled voice flows on these. */
  fun setHubLinks(linkIds: List<String>, onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete()
      return
    }
    handler.post {
      hubRelay?.setHubLinks(linkIds)
      onComplete()
    }
  }

  // ---------------- phone-served web console (ADR-053) ----------------

  /** Console events for JS: `request` (an API call to answer) and `state` (running or not). */
  fun addConsoleListener(listener: (Map<String, Any?>) -> Unit): () -> Unit {
    consoleListeners.add(listener)
    return { consoleListeners.remove(listener) }
  }

  /**
   * Serves the web console on the phone's Wi-Fi address: HTTP on [port], HTTPS on port + 1.
   * Needs the engine running (voice goes through it). Answers the console address and PIN.
   */
  fun startConsole(context: Context, port: Int, onComplete: (Result<ConsoleInfo>) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(Result.failure(IllegalStateException("ENGINE_NOT_RUNNING")))
    }
    val appContext = context.applicationContext
    handler.post {
      consolePort = port.coerceIn(1024, 65534)
      if (consolePin == null) consolePin = ConsoleServer.makePin(6)
      val err = startConsoleOnEngineThread(appContext, handler)
      val info = consoleInfo
      if (err != null || info == null) {
        consolePin = null
        onComplete(Result.failure(IllegalStateException(err ?: "START_FAILED")))
      } else {
        onComplete(Result.success(info))
      }
    }
  }

  fun stopConsole(onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null) {
      consolePin = null
      return onComplete()
    }
    handler.post {
      consolePin = null
      stopConsoleOnEngineThread()
      onComplete()
    }
  }

  fun getConsoleInfo(): ConsoleInfo? = consoleInfo

  /** JS's answer to a console `request` event. */
  fun consoleRespond(id: Long, status: Int, body: String) {
    consoleRequests.remove(id)?.invoke(status.coerceIn(200, 599), body)
  }

  /** Tells open consoles that state, chat or map changed. */
  fun consoleNotify(topic: String) {
    consoleServer?.notify(topic)
  }

  fun setConsoleNames(names: Map<String, String>) {
    consoleNames = names.entries.take(512).associate { it.key.lowercase() to it.value.take(64) }
  }

  private fun emitConsole(payload: Map<String, Any?>) {
    for (l in consoleListeners) runCatching { l(payload) }
  }

  private fun emitConsoleState() {
    val info = consoleInfo
    emitConsole(
      mapOf(
        "type" to "state",
        "running" to (info != null),
        "wanted" to (consolePin != null),
        "ip" to info?.ip,
        "httpPort" to info?.httpPort,
        "httpsPort" to info?.httpsPort
      )
    )
  }

  private fun consoleAsset(appContext: Context, path: String): ByteArray? {
    consoleAssetCache[path]?.let { return it }
    return try {
      appContext.assets.open("console/$path").use { it.readBytes() }.also { consoleAssetCache[path] = it }
    } catch (_: Exception) {
      null
    }
  }

  /** Returns an error code, or null once the console is up. */
  private fun startConsoleOnEngineThread(appContext: Context, handler: Handler): String? {
    stopConsoleOnEngineThread(keepWanted = true)
    val pin = consolePin ?: return "NOT_WANTED"
    val ip = boundAddress ?: run {
      emitConsoleState()
      return "NO_WIFI"
    }
    val voice = ConsoleVoice(
      engine = object : ConsoleVoice.Engine {
        override fun pttDown(room: Int) = consolePttDownOnEngineThread(room.toLong())
        override fun pttUp(room: Int) = releaseOnEngineThread(room.toLong())
        override fun sendVoiceFrame(room: Int, opus: ByteArray) {
          engineCore?.sendVoiceFrame(room.toLong(), opus, monoClock.nowMs())
        }
      },
      nameOf = { id -> consoleNames[id.lowercase()] ?: id.take(8) },
      nowMs = { monoClock.nowMs() }
    )
    val server = ConsoleServer(
      assets = { path -> consoleAsset(appContext, path) },
      api = { req, respond ->
        val id = consoleRequestSeq.incrementAndGet()
        consoleRequests[id] = respond
        // The server waits 10 s at most; drop the callback after that either way.
        handler.postDelayed({ consoleRequests.remove(id) }, 15_000L)
        emitConsole(
          mapOf(
            "type" to "request",
            "id" to id.toDouble(),
            "method" to req.method,
            "path" to req.path,
            "query" to req.query,
            "body" to req.body
          )
        )
      },
      voice = { ws -> attachConsoleSocket(ws, handler) },
      log = { msg -> Log.i("WtConsole", msg) },
      pin = pin,
      files = BlobImporter.store(appContext)
    )
    try {
      val bind = InetAddress.getByName(ip)
      val httpPort = server.listen(consolePort, null, bind)
      // Also on loopback, for this phone's own browser (http://localhost is a secure origin).
      runCatching { server.listen(consolePort, null, InetAddress.getLoopbackAddress()) }
      var httpsPort: Int? = null
      var fingerprint: String? = null
      try {
        val cert = SelfCert.loadOrMake(File(appContext.filesDir, "wt_console"), ip)
        httpsPort = server.listen(consolePort + 1, cert.sslContext(), bind)
        fingerprint = cert.fingerprint
      } catch (e: Exception) {
        Log.w("WtConsole", "https listener failed: ${e.javaClass.simpleName}")
      }
      consoleServer = server
      consoleVoice = voice
      consoleInfo = ConsoleInfo(ip, httpPort, httpsPort, pin, fingerprint)
    } catch (e: Exception) {
      Log.w("WtConsole", "console listener failed: ${e.javaClass.simpleName}")
      runCatching { server.close() }
      emitConsoleState()
      return "PORT_IN_USE"
    }
    val tick = object : Runnable {
      override fun run() {
        if (consoleTick !== this) return
        consoleVoice?.tick()
        handler.postDelayed(this, 250L)
      }
    }
    consoleTick = tick
    handler.postDelayed(tick, 250L)
    Log.i("WtConsole", "console on http://$ip:${consoleInfo?.httpPort}/")
    emitConsoleState()
    return null
  }

  private fun stopConsoleOnEngineThread(keepWanted: Boolean = false) {
    val hadServer = consoleServer != null
    consoleTick = null
    runCatching { consoleVoice?.close() }
    consoleVoice = null
    runCatching { consoleServer?.close() }
    consoleServer = null
    consoleInfo = null
    for (cb in consoleRequests.values) runCatching { cb(503, "{\"error\":\"Console stopped\"}") }
    consoleRequests.clear()
    if (!keepWanted) consolePin = null
    if (hadServer || !keepWanted) emitConsoleState()
  }

  private class ConsoleClient(val ws: WsConnection) : ConsoleVoice.Client {
    override val isOpen: Boolean get() = ws.isOpen
    override val buffered: Int get() = ws.buffered
    override fun sendText(text: String) = ws.sendText(text)
    override fun sendBinary(data: ByteArray) = ws.sendBinary(data)
    override fun close(code: Int) = ws.close(code)
  }

  /** Called on a server connection thread; every voice event hops to the engine thread. */
  private fun attachConsoleSocket(ws: WsConnection, handler: Handler) {
    val client = ConsoleClient(ws)
    handler.post { consoleVoice?.attach(client) ?: ws.close(1001) }
    ws.handlers = object : WsConnection.Handlers {
      override fun onText(text: String) {
        handler.post { consoleVoice?.onText(client, text) }
      }
      override fun onBinary(data: ByteArray) {
        handler.post { consoleVoice?.onBinary(client, data) }
      }
      override fun onClose() {
        handler.post { consoleVoice?.detach(client) }
      }
    }
  }

  /**
   * Floor request from a console. The phone's own PTT on that channel wins ("busy" with this
   * phone's name); no key answers nothing, which the console reports as stopped.
   */
  private fun consolePttDownOnEngineThread(roomId: Long) {
    val core = engineCore ?: return
    if (!netActive.get() || !core.hasRoomKey(roomId)) return
    if (audioPipeline?.isCapturing(roomId) == true) {
      val own = localIdentity?.shortId?.let { ProtocolHelpers.bytesToHex(it) }
      consoleVoice?.onLocal("busy", roomId.toInt(), own)
      return
    }
    val now = monoClock.nowMs()
    core.pttDown(roomId, null, now)
    tickScheduler?.reschedule()
    emitFloorEventIfPresentOnEngineThread(roomId)
    refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
  }

  private fun isConsoleRoomOnEngineThread(roomId: Long): Boolean =
    consoleVoice?.consoleRooms()?.contains(roomId.toInt()) == true

  /** Per hub link: tunnelled packets in and out. */
  fun hubRelayStats(onComplete: (List<HubRelay.LinkStats>) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete(emptyList())
      return
    }
    handler.post { onComplete(hubRelay?.stats() ?: emptyList()) }
  }

  fun connectLink(peerIdHex: String, onComplete: (ConnectLinkActionResult) -> Unit) {
    val normalized = peerIdHex.lowercase()
    if (!DiscoveryCodec.isLowercaseHex(normalized, DiscoveryCodec.PEER_ID_HEX_LEN)) {
      return onComplete(ConnectLinkActionResult.Err("INVALID_PEER_ID"))
    }
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(ConnectLinkActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      val core = engineCore
      val tcp = tcpLinkManager
      if (!netActive.get() || core == null || tcp == null) {
        onComplete(ConnectLinkActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      val peer = core.getPeer(normalized)
      val static = if (peer == null) staticPeers[normalized] else null
      if (peer == null && static == null) {
        onComplete(ConnectLinkActionResult.Err("PEER_NOT_FOUND"))
        return@post
      }
      val wifiNet = activeWifiNetwork
      val res = if (peer != null) {
        tcp.connectLink(
          ip = peer.ip,
          port = peer.tcpPort,
          claimedPeerIdHex = peer.peerIdHex,
          bindSocket = { sock -> WifiNetworkBinder.bindSocketBestEffort(wifiNet, sock) }
        )
      } else {
        // A hub at another site (ADR-052): not bound to Wi-Fi, so it goes over the default
        // network (mobile data when the site Wi-Fi has no internet). DNS names resolve on the
        // link's own thread.
        tcp.connectLink(ip = static!!.first, port = static.second, claimedPeerIdHex = normalized)
      }
      refreshNetSnapshotOnEngineThread()
      when (res) {
        is TcpConnectResult.Ok -> onComplete(ConnectLinkActionResult.Ok(res.linkId))
        is TcpConnectResult.Err -> onComplete(ConnectLinkActionResult.Err(res.reason))
      }
    }
  }

  fun sendHandshakeFrame(
    linkId: String,
    frameHex: String,
    onComplete: (NetActionResult) -> Unit
  ) {
    val frameBytes = decodeArbitraryHex(frameHex)
      ?: return onComplete(NetActionResult.Err("INVALID_FRAME"))
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      val tcp = tcpLinkManager
      if (!netActive.get() || tcp == null) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      when (val res = tcp.sendHandshakeFrame(linkId, frameBytes)) {
        is TcpLinkActionResult.Ok -> onComplete(NetActionResult.Ok)
        is TcpLinkActionResult.Err -> onComplete(NetActionResult.Err(res.reason))
      }
    }
  }

  fun setSessionKeys(
    linkId: String,
    role: String,
    sendKeyHex: String,
    recvKeyHex: String,
    peerIdHex: String?,
    onComplete: (NetActionResult) -> Unit
  ) {
    val sendKey = decodeFixedHex(sendKeyHex, 32)
      ?: return onComplete(NetActionResult.Err("INVALID_KEYS"))
    val recvKey = decodeFixedHex(recvKeyHex, 32)
    if (recvKey == null) {
      sendKey.fill(0)
      return onComplete(NetActionResult.Err("INVALID_KEYS"))
    }
    val normalizedPeerId = peerIdHex?.lowercase()
    if (normalizedPeerId != null && !DiscoveryCodec.isLowercaseHex(normalizedPeerId, DiscoveryCodec.PEER_ID_HEX_LEN)) {
      sendKey.fill(0)
      recvKey.fill(0)
      return onComplete(NetActionResult.Err("INVALID_PEER_ID"))
    }
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      sendKey.fill(0)
      recvKey.fill(0)
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      try {
        val tcp = tcpLinkManager
        if (!netActive.get() || tcp == null) {
          onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        } else {
          when (val res = tcp.setSessionKeys(linkId, role, sendKey, recvKey, normalizedPeerId)) {
            is TcpLinkActionResult.Ok -> {
              refreshNetSnapshotOnEngineThread()
              onComplete(NetActionResult.Ok)
            }
            is TcpLinkActionResult.Err -> {
              refreshNetSnapshotOnEngineThread()
              onComplete(NetActionResult.Err(res.reason))
            }
          }
        }
      } finally {
        sendKey.fill(0)
        recvKey.fill(0)
      }
    }
  }

  fun sendMessage(
    linkId: String,
    messageHex: String,
    onComplete: (NetActionResult) -> Unit
  ) {
    val msgBytes = decodeArbitraryHex(messageHex)
      ?: return onComplete(NetActionResult.Err("INVALID_HEX"))
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      val tcp = tcpLinkManager
      if (!netActive.get() || tcp == null) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      when (val res = tcp.sendMessage(linkId, msgBytes)) {
        is TcpLinkActionResult.Ok -> {
          refreshAndMaybeEmitStatsOnEngineThread(monoClock.nowMs(), force = false)
          onComplete(NetActionResult.Ok)
        }
        is TcpLinkActionResult.Err -> onComplete(NetActionResult.Err(res.reason))
      }
    }
  }

  fun closeLink(linkId: String, reason: String?, onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete()
      return
    }
    handler.post {
      runCatching {
        tcpLinkManager?.closeLink(linkId, reason ?: "CLOSED")
        refreshNetSnapshotOnEngineThread()
      }
      onComplete()
    }
  }

  fun setPeerAuthenticated(
    peerIdHex: String,
    authenticated: Boolean,
    onComplete: (NetActionResult) -> Unit
  ) {
    val normalized = peerIdHex.lowercase()
    if (!DiscoveryCodec.isLowercaseHex(normalized, DiscoveryCodec.PEER_ID_HEX_LEN)) {
      return onComplete(NetActionResult.Err("INVALID_PEER_ID"))
    }
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      val core = engineCore
      if (!netActive.get() || core == null) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      val ok = core.markPeerAuthenticated(normalized, authenticated)
      refreshNetSnapshotOnEngineThread()
      if (ok) {
        emitPeersNowOnEngineThread()
        onComplete(NetActionResult.Ok)
      } else {
        onComplete(NetActionResult.Err("PEER_NOT_FOUND"))
      }
    }
  }

  fun devResourceSnapshot(): Map<String, Any?> =
    ResourceSnapshotReader.toMap(ResourceSnapshotReader.capture())

  fun devStartSyntheticVoice(roomId: Long, onComplete: (NetActionResult) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    if (localIdentity == null) {
      return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))
    }
    handler.post {
      val core = engineCore
      if (!netActive.get() || core == null) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      stopSyntheticVoiceOnEngineThread(roomId, handler)
      // Synthetic frames replace the mic for this burst (they are not decodable Opus).
      audioPipeline?.onStopCapture(roomId)
      val scheduler = AbsoluteVoiceScheduler(
        startMs = SystemClock.uptimeMillis(),
        periodMs = SYNTHETIC_VOICE_INTERVAL_MS
      )
      voiceTxStats.startNewBurst()
      lateinit var ticker: Runnable
      ticker = Runnable {
        val activeCore = engineCore
        if (!netActive.get() || activeCore == null) {
          syntheticVoiceRunnables.remove(roomId)
          return@Runnable
        }
        val st = activeCore.getRoomFloorState(roomId)
        if (st == null || st.status != FloorStatus.TALKING) {
          syntheticVoiceRunnables.remove(roomId)
          return@Runnable
        }
        val uptimeNow = SystemClock.uptimeMillis()
        val step = scheduler.onTick(uptimeNow)
        val now = monoClock.nowMs()
        val seqNum = syntheticVoiceCounter++
        val payload = ByteArray(SYNTHETIC_VOICE_PAYLOAD_BYTES) { idx ->
          ((seqNum + idx) and 0xFFL).toByte()
        }
        activeCore.sendVoiceFrame(roomId, payload, now)
        voiceTxStats.recordSend(uptimeNow, step.skippedLate)
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
        if (syntheticVoiceRunnables[roomId] === ticker) {
          handler.postAtTime(ticker, step.nextDueMs)
        }
      }
      syntheticVoiceRunnables[roomId] = ticker
      handler.postAtTime(ticker, scheduler.startMs)
      onComplete(NetActionResult.Ok)
    }
  }

  fun devStopSyntheticVoice(roomId: Long, onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete()
      return
    }
    handler.post {
      stopSyntheticVoiceOnEngineThread(roomId, handler)
      onComplete()
    }
  }

  fun devResetVoiceRxStats(onComplete: () -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      onComplete()
      return
    }
    handler.post {
      engineCore?.clearVoiceRxStats()
      voiceTxStats.clear()
      audioPipeline?.clearStats()
      refreshAndMaybeEmitStatsOnEngineThread(monoClock.nowMs(), force = true)
      onComplete()
    }
  }

  /**
   * DEV PTT press. With [delayMs]/[holdMs] the press (and release after [holdMs]) is scheduled
   * on the engine thread, so a burst can start and run with the screen off or the app in the
   * background (JS timers pause there). The callback then reports "scheduled".
   */
  fun devPttDown(
    roomId: Long,
    priority: Int?,
    delayMs: Long = 0L,
    holdMs: Long = 0L,
    onComplete: (NetActionResult) -> Unit
  ) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    if (localIdentity == null) {
      return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))
    }
    if (delayMs > 0L || holdMs > 0L) {
      val delay = delayMs.coerceIn(0L, DEV_TIMED_PTT_MAX_MS)
      val hold = holdMs.coerceIn(0L, DEV_TIMED_PTT_MAX_MS)
      handler.postDelayed({
        devPttDown(roomId, priority) { }
        if (hold > 0L) {
          handler.postDelayed({ devPttUp(roomId) { } }, hold)
        }
      }, delay)
      return onComplete(NetActionResult.Ok)
    }
    handler.post { onComplete(pressOnEngineThread(roomId, priority, requireRoomKey = false)) }
  }

  /**
   * User PTT press (not DEV-gated). Fails with `NO_ROOM_KEY` when the room has no key, so the
   * UI never shows "talking" for a room nobody can hear.
   */
  fun pttDown(roomId: Long, priority: Int?, onComplete: (NetActionResult) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    if (localIdentity == null) {
      return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))
    }
    handler.post { onComplete(pressOnEngineThread(roomId, priority, requireRoomKey = true)) }
  }

  /** User PTT release (not DEV-gated). */
  fun pttUp(roomId: Long, onComplete: (NetActionResult) -> Unit) = devPttUp(roomId, onComplete)

  private fun pressOnEngineThread(
    roomId: Long,
    priority: Int?,
    requireRoomKey: Boolean
  ): NetActionResult {
    val core = engineCore
    if (core == null || !netActive.get()) {
      return NetActionResult.Err("ENGINE_NOT_RUNNING")
    }
    if (requireRoomKey && !core.hasRoomKey(roomId)) {
      return NetActionResult.Err("NO_ROOM_KEY")
    }
    // A console browser is talking on this channel with this phone's identity (ADR-053).
    if (isConsoleRoomOnEngineThread(roomId)) {
      return NetActionResult.Err("CONSOLE_TALKING")
    }
    val now = monoClock.nowMs()
    core.pttDown(roomId, priority, now)
    tickScheduler?.reschedule()
    emitFloorEventIfPresentOnEngineThread(roomId)
    refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
    return NetActionResult.Ok
  }

  fun devPttUp(roomId: Long, onComplete: (NetActionResult) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      if (engineCore == null || !netActive.get()) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      stopSyntheticVoiceOnEngineThread(roomId, handler)
      // The phone's own release must not end a console's talk (its press was refused, ADR-053).
      if (isConsoleRoomOnEngineThread(roomId)) {
        onComplete(NetActionResult.Err("CONSOLE_TALKING"))
        return@post
      }
      releaseOnEngineThread(roomId)
      onComplete(NetActionResult.Ok)
    }
  }

  private fun releaseOnEngineThread(roomId: Long) {
    val core = engineCore ?: return
    if (!netActive.get()) return
    val now = monoClock.nowMs()
    core.pttUp(roomId, now)
    tickScheduler?.reschedule()
    emitFloorEventIfPresentOnEngineThread(roomId)
    refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
  }

  fun devSendFloorTest(
    roomId: Long,
    priority: Int?,
    holdMs: Long,
    onComplete: (NetActionResult) -> Unit
  ) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    if (localIdentity == null) {
      return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))
    }
    val clampedHold = holdMs.coerceIn(0L, 5_000L)
    handler.post {
      val core = engineCore
      if (core == null || !netActive.get()) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      val now = monoClock.nowMs()
      core.pttDown(roomId, priority, now)
      tickScheduler?.reschedule()
      emitFloorEventIfPresentOnEngineThread(roomId)
      refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
      if (clampedHold == 0L) {
        core.pttUp(roomId, now)
        tickScheduler?.reschedule()
        emitFloorEventIfPresentOnEngineThread(roomId)
        refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
      } else {
        handler.postDelayed(
          {
            val activeCore = engineCore ?: return@postDelayed
            if (!netActive.get()) return@postDelayed
            val t = monoClock.nowMs()
            activeCore.pttUp(roomId, t)
            tickScheduler?.reschedule()
            emitFloorEventIfPresentOnEngineThread(roomId)
            refreshAndMaybeEmitStatsOnEngineThread(t, force = true)
          },
          clampedHold
        )
      }
      onComplete(NetActionResult.Ok)
    }
  }

  fun requestStart(
    context: Context,
    notificationTitle: String?,
    notificationText: String?,
    onComplete: (StartResult) -> Unit
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)

    if (sm.snapshot().state == EngineState.RUNNING) {
      onComplete(StartResult.Success)
      return
    }

    if (!PermissionChecks.hasRecordAudio(appContext)) {
      sm.emitError(
        EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED.code,
        "RECORD_AUDIO permission is required before starting the engine"
      )
      onComplete(StartResult.Failure(EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED))
      return
    }

    val handler = synchronized(guard) {
      ensureEngineHandlerLocked()
    }

    handler.post {
      when (sm.beginStart()) {
        EngineStateMachine.BeginStartOutcome.ALREADY_RUNNING -> {
          onComplete(StartResult.Success)
        }
        EngineStateMachine.BeginStartOutcome.ALREADY_STARTING -> {
          synchronized(guard) {
            if (sm.snapshot().state == EngineState.RUNNING) {
              onComplete(StartResult.Success)
            } else {
              pendingStartCallbacks.add(onComplete)
            }
          }
        }
        EngineStateMachine.BeginStartOutcome.BUSY_STOPPING -> {
          sm.emitError(
            EngineErrorReason.SERVICE_START_FAILED.code,
            "Engine is currently stopping"
          )
          onComplete(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        }
        EngineStateMachine.BeginStartOutcome.ENTERED_STARTING -> {
          synchronized(guard) {
            pendingStartCallbacks.add(onComplete)
            scheduleStartTimeoutLocked(handler, sm)
          }
          val intent = Intent(appContext, EngineService::class.java).apply {
            action = EngineService.ACTION_START
            if (!notificationTitle.isNullOrBlank()) {
              putExtra(EngineService.EXTRA_NOTIFICATION_TITLE, notificationTitle)
            }
            if (!notificationText.isNullOrBlank()) {
              putExtra(EngineService.EXTRA_NOTIFICATION_TEXT, notificationText)
            }
          }
          try {
            ContextCompat.startForegroundService(appContext, intent)
          } catch (t: Throwable) {
            val reason = mapStartException(t)
            failStartOnEngineThread(
              sm = sm,
              reason = reason,
              message = t.message ?: "Failed to start EngineService"
            )
          }
        }
      }
    }
  }

  fun onServiceForegroundStarted(service: EngineService) {
    val appContext = service.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) {
      activeService = service
      engineHandler
    }
    if (handler == null) {
      service.stopForegroundAndSelf()
      synchronized(guard) {
        if (activeService === service) {
          activeService = null
        }
      }
      return
    }

    handler.post {
      cancelStartTimeout()
      val currentState = sm.snapshot().state
      if (currentState == EngineState.STARTING) {
        val netOk = startNetworkOnEngineThread(appContext, handler, sm)
        if (!netOk) {
          failStartOnEngineThread(
            sm = sm,
            reason = EngineErrorReason.SERVICE_START_FAILED,
            message = "Failed to bind network sockets"
          )
          return@post
        }
        val enteredRunning = sm.onStarted()
        if (enteredRunning) {
          OfflineNotice.online(appContext)
          refreshNetSnapshotOnEngineThread()
          resolveStartCallbacks(StartResult.Success)
        } else {
          teardownNetworkOnEngineThread()
          service.stopForegroundAndSelf()
          synchronized(guard) {
            if (activeService === service) {
              activeService = null
            }
            quitEngineThreadLocked()
          }
          resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        }
      } else if (currentState != EngineState.RUNNING) {
        teardownNetworkOnEngineThread()
        service.stopForegroundAndSelf()
        synchronized(guard) {
          if (activeService === service) {
            activeService = null
          }
          if (sm.snapshot().state == EngineState.STOPPED) {
            quitEngineThreadLocked()
          }
        }
      }
    }
  }

  fun onServiceStartFailed(
    context: Context,
    reason: EngineErrorReason,
    message: String
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) { engineHandler }
    if (handler != null) {
      handler.post {
        failStartOnEngineThread(sm, reason, message)
      }
    } else {
      failStartOnEngineThread(sm, reason, message)
    }
  }

  fun requestStop(
    context: Context,
    reason: String? = null,
    onComplete: () -> Unit = {}
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)
    OfflineNotice.stoppedByUser(appContext)

    if (sm.snapshot().state == EngineState.STOPPED) {
      onComplete()
      return
    }

    val handler = synchronized(guard) {
      pendingStopCallbacks.add(onComplete)
      engineHandler
    }

    if (handler != null) {
      handler.post {
        performStopOnEngineThread(appContext, sm, reason)
      }
    } else {
      performStopOnEngineThread(appContext, sm, reason)
    }
  }

  /**
   * The app left the recent apps (ADR-072). The engine stays online for SOS and alarms, but the
   * microphone closes: no finger is on the talk button any more, and nobody expects a closed app
   * to listen. A console that talks for this phone goes on.
   */
  fun onAppSwipedAway() {
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post {
      val core = engineCore ?: return@post
      if (!netActive.get()) return@post
      if (VoicePrefs.current().vox) {
        handsFreePaused = true
        audioPipeline?.setVox(false)
        service()?.let {
          NotificationHelper.updateText(it, NotificationHelper.HANDS_FREE_PAUSED_TEXT)
        }
      }
      for (state in core.listRoomFloorStates()) {
        val room = state.config.roomId
        if (state.status == FloorStatus.TALKING && !isConsoleRoomOnEngineThread(room)) {
          releaseOnEngineThread(room)
        }
      }
    }
  }

  /** The app is on the screen again. */
  fun onAppOpened() {
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post {
      if (!handsFreePaused) return@post
      handsFreePaused = false
      if (!netActive.get()) return@post
      if (VoicePrefs.current().vox) audioPipelineOnEngineThread(handler).setVox(true)
      service()?.let { NotificationHelper.updateText(it, NotificationHelper.DEFAULT_TEXT) }
    }
  }

  private fun service(): EngineService? = synchronized(guard) { activeService }

  /** Neither online nor on the way. */
  fun isStopped(): Boolean =
    synchronized(guard) { stateMachine }?.snapshot()?.state.let {
      it == null || it == EngineState.STOPPED
    }

  /** The CPU is awake while the lock is held, so this timer comes on time. */
  private val stayOnline = object : Runnable {
    override fun run() {
      if (!netActive.get()) return
      val (handler, locks) = synchronized(guard) { engineHandler to lockManager }
      locks?.renew()
      service()?.let { OfflineNotice.moveAlarm(it.applicationContext) }
      handler?.postDelayed(this, OfflineNotice.MOVE_ALARM_MS)
    }
  }

  fun onServiceDestroyed(service: EngineService) {
    val appContext = service.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) {
      if (activeService === service) {
        activeService = null
      }
      engineHandler
    }

    if (sm.snapshot().state == EngineState.STOPPED) {
      teardownNetworkOnEngineThread()
      synchronized(guard) {
        quitEngineThreadLocked()
      }
      resolveStopCallbacks()
      return
    }

    if (handler != null) {
      handler.post {
        cancelStartTimeout()
        teardownNetworkOnEngineThread()
        sm.finishStop(reason = "service_destroyed")
        synchronized(guard) {
          quitEngineThreadLocked()
        }
        resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        resolveStopCallbacks()
      }
    } else {
      cancelStartTimeout()
      teardownNetworkOnEngineThread()
      sm.finishStop(reason = "service_destroyed")
      resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
      resolveStopCallbacks()
    }
  }

  fun mapStartException(t: Throwable): EngineErrorReason {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t is ForegroundServiceStartNotAllowedException) {
      return EngineErrorReason.START_NOT_ALLOWED
    }
    if (t is SecurityException) {
      return EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED
    }
    return EngineErrorReason.SERVICE_START_FAILED
  }

  private fun startNetworkOnEngineThread(
    appContext: Context,
    handler: Handler,
    sm: EngineStateMachine
  ): Boolean {
    if (netActive.get()) {
      return true
    }

    val wifiBinding = WifiNetworkBinder.resolveWifiBinding(appContext)
    activeWifiNetwork = wifiBinding.network
    boundAddress = wifiBinding.localIpv4
    discoveryDesired = false
    statsThrottler.reset()
    peersThrottler.reset()
    peersTrailingPending = false

    lateinit var coreRef: EngineCore
    val udp = UdpAdapter(
      dispatchToEngine = { runnable -> handler.post(runnable) },
      onDatagram = { srcIp, srcPort, bytes ->
        if (!netActive.get()) return@UdpAdapter
        val now = monoClock.nowMs()
        coreRef.onDatagram(srcIp, srcPort, bytes, now)
        tickScheduler?.reschedule()
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
    )

    val sink = EngineSink { event ->
      handleCoreSinkEventOnEngineThread(event)
    }

    coreRef = EngineCore(
      udpOut = udp,
      clock = monoClock,
      random = engineRandom,
      sink = sink,
      floorSeqStore = PrefsFloorSeqStore(appContext)
    )

    localIdentity?.let { id ->
      coreRef.setLocalIdentity(
        peerId = id.peerId,
        shortId = id.shortId,
        defaultPriority = id.defaultPriority,
        teamId = id.teamId
      )
    }

    val tcp = TcpLinkManager(
      clock = monoClock,
      onEvent = { ev ->
        handler.post {
          if (!netActive.get()) return@post
          handleTcpManagerEventOnEngineThread(ev)
        }
      }
    )

    val nsd = NsdAdapter(
      context = appContext,
      engineHandler = handler,
      onPeerResolved = { record, ip, instanceChanged ->
        if (!netActive.get()) return@NsdAdapter
        val now = monoClock.nowMs()
        coreRef.onPeerDiscovered(record, ip, now, nsdPresent = true)
        if (instanceChanged) {
          tcp.probePeerLink(record.peerIdHex)
        }
        refreshNetSnapshotOnEngineThread()
      },
      onPeerLost = { peerIdHex ->
        if (!netActive.get()) return@NsdAdapter
        coreRef.onPeerNsdLost(peerIdHex, monoClock.nowMs())
        refreshNetSnapshotOnEngineThread()
      },
      onError = { code, message ->
        sm.emitError(code, message)
      }
    )

    val scheduler = TickScheduler(
      handler = handler,
      clock = monoClock,
      nextDelayProvider = { now -> coreRef.nextTickDelayMs(now) },
      onTick = { now ->
        if (!netActive.get()) return@TickScheduler
        coreRef.onTick(now)
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
    )

    try {
      udp.start(
        port = ProtocolConstants.UDP_VOICE_FLOOR_PORT,
        bindNetwork = { sock -> WifiNetworkBinder.bindDatagramSocketBestEffort(wifiBinding.network, sock) }
      )
      tcp.start(port = ProtocolConstants.TCP_CONTROL_PORT)
    } catch (_: Throwable) {
      runCatching { tcp.stop() }
      runCatching { udp.stop() }
      runCatching { coreRef.clearKeys() }
      return false
    }

    val relay = HubRelay(
      sendToLink = { linkId, message -> tcp.sendMessage(linkId, message) is TcpLinkActionResult.Ok },
      relayToLan = { wire, repeat -> coreRef.relayToLan(wire, repeat, monoClock.nowMs()) },
      ingest = { wire, sourceLinkId ->
        coreRef.onDatagram("", 0, wire, monoClock.nowMs(), source = sourceLinkId)
        tickScheduler?.reschedule()
      }
    )
    coreRef.packetTap = { bytes, type, source -> relay.onPacket(bytes, type, source) }

    engineCore = coreRef
    hubRelay = relay
    udpAdapter = udp
    tcpLinkManager = tcp
    nsdAdapter = nsd
    tickScheduler = scheduler
    unregisterWifiCallback = WifiNetworkBinder.registerWifiCallback(
      context = appContext,
      onWifiLost = {
        handler.post {
          if (!netActive.get()) return@post
          handleWifiNetworkLostOnEngineThread()
        }
      },
      onWifiAvailable = {
        handler.post {
          if (!netActive.get()) return@post
          handleWifiNetworkAvailableOnEngineThread(appContext)
        }
      }
    )
    netActive.set(true)
    handsFreePaused = false
    handler.removeCallbacks(stayOnline)
    handler.postDelayed(stayOnline, OfflineNotice.MOVE_ALARM_MS)
    floorCues.reset()
    if (SafetyPrefs.manDownEnabled(appContext)) startManDownOnEngineThread(appContext, handler)
    listenRoomId = ListenRoomPrefs.get(appContext)
    cuePlayer = CuePlayer(appContext)
    blackboxOn = BlackboxPrefs.enabled(appContext)
    blackboxStore(appContext)
    // The console was on before the engine stopped: serve it again (same PIN).
    if (consolePin != null) startConsoleOnEngineThread(appContext, handler)
    // Build the capture rig now so the first PTT does not pay AudioRecord/codec setup.
    audioPipelineOnEngineThread(handler).prewarm()
    // RNNoise model (ADR-047) loads off the engine thread; VOX starts once it is ready.
    VoicePrefs.get(appContext)
    Thread({
      RnNoise.load(appContext)
      handler.post {
        if (netActive.get() && !handsFreePaused && VoicePrefs.current().vox) {
          audioPipelineOnEngineThread(handler).setVox(true)
        }
      }
    }, "wt-rnnoise-load").start()
    refreshNetSnapshotOnEngineThread()
    return true
  }

  private fun handleWifiNetworkLostOnEngineThread() {
    activeWifiNetwork = null
    boundAddress = null
    stopConsoleOnEngineThread(keepWanted = true)
    tcpLinkManager?.closeAllLinks("NETWORK_CHANGED")
    engineCore?.onNetworkChanged()
    nsdAdapter?.stop()
    emitPeersNowOnEngineThread()
    emitNetEvent(
      mapOf(
        "type" to "networkChanged",
        "available" to false,
        "boundAddress" to null,
        "tsMs" to System.currentTimeMillis()
      )
    )
    refreshAndMaybeEmitStatsOnEngineThread(monoClock.nowMs(), force = true)
  }

  private fun handleWifiNetworkAvailableOnEngineThread(appContext: Context) {
    val wifiBinding = WifiNetworkBinder.resolveWifiBinding(appContext)
    activeWifiNetwork = wifiBinding.network
    boundAddress = wifiBinding.localIpv4
    tcpLinkManager?.closeAllLinks("NETWORK_CHANGED")
    engineCore?.onNetworkChanged()

    // Re-bind UDP socket to the fresh Wi-Fi network so packets route cleanly after reconnect
    val udp = udpAdapter
    if (udp != null) {
      val port = udp.localPort().takeIf { it > 0 } ?: ProtocolConstants.UDP_VOICE_FLOOR_PORT
      runCatching {
        udp.stop()
        udp.start(
          port = port,
          bindNetwork = { sock -> WifiNetworkBinder.bindDatagramSocketBestEffort(wifiBinding.network, sock) }
        )
      }
    }

    // Restart NSD discovery cleanly if it was active before the Wi-Fi drop
    val nsd = nsdAdapter
    val id = localIdentity
    if (discoveryDesired && nsd != null && id != null) {
      runCatching {
        nsd.stop()
        val record = DiscoveryCodec.build(
          peerId = id.peerId,
          teamId = id.teamId,
          udpPort = udpAdapter?.localPort()?.takeIf { it > 0 } ?: ProtocolConstants.UDP_VOICE_FLOOR_PORT,
          tcpPort = tcpLinkManager?.localPort()?.takeIf { it > 0 } ?: ProtocolConstants.TCP_CONTROL_PORT
        )
        val instanceName = DiscoveryCodec.generateInstanceName(engineRandom)
        nsd.start(record, instanceName)
      }
    }
    emitNetEvent(
      mapOf(
        "type" to "networkChanged",
        "available" to true,
        "boundAddress" to boundAddress,
        "tsMs" to System.currentTimeMillis()
      )
    )
    // The console follows the phone to its new Wi-Fi address.
    val handler = synchronized(guard) { engineHandler }
    if (consolePin != null && handler != null) startConsoleOnEngineThread(appContext, handler)
    refreshAndMaybeEmitStatsOnEngineThread(monoClock.nowMs(), force = true)
  }

  private fun teardownNetworkOnEngineThread() {
    if (!netActive.compareAndSet(true, false)) {
      latestNetSnapshot = emptyNetSnapshot()
      return
    }
    val handler = synchronized(guard) { engineHandler }
    if (handler != null) {
      stopAllSyntheticVoiceOnEngineThread(handler)
    } else {
      syntheticVoiceRunnables.clear()
    }
    runCatching { manDownMonitor?.stop() }
    manDownMonitor = null
    runCatching { stopConsoleOnEngineThread(keepWanted = true) }
    runCatching { audioPipeline?.stopAll() }
    audioPipeline = null
    runCatching { blackboxStoreRef?.endAll(System.currentTimeMillis()) }
    blackboxTxSeq.clear()
    cuePlayer?.release()
    cuePlayer = null
    floorCues.reset()
    val unregWifi = unregisterWifiCallback
    val scheduler = tickScheduler
    val nsd = nsdAdapter
    val tcp = tcpLinkManager
    val udp = udpAdapter
    val core = engineCore

    unregisterWifiCallback = null
    tickScheduler = null
    nsdAdapter = null
    core?.packetTap = null
    hubRelay = null
    tcpLinkManager = null
    udpAdapter = null
    engineCore = null
    activeWifiNetwork = null
    boundAddress = null
    discoveryDesired = false

    runCatching { unregWifi?.invoke() }
    runCatching { scheduler?.cancel() }
    runCatching { nsd?.stop() }
    runCatching { tcp?.stop() }
    runCatching { udp?.stop() }
    runCatching { core?.clearKeys() }

    latestNetSnapshot = emptyNetSnapshot()
  }

  private fun isHeardRoomOnEngineThread(roomId: Long): Boolean {
    val listen = listenRoomId
    return ListenRoomFilter.isHeard(listen, roomId, listen != null && engineCore?.hasRoomKey(listen) == true)
  }

  /** True while the engine network is up. */
  fun isOnline(): Boolean = netActive.get()

  /** Man-down alarm switch (ADR-042). Starts or stops the monitor at once if online. */
  fun getManDownEnabled(context: Context): Boolean = SafetyPrefs.manDownEnabled(context)

  fun setManDownEnabled(context: Context, enabled: Boolean) {
    SafetyPrefs.setManDownEnabled(context, enabled)
    val appContext = context.applicationContext
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post {
      if (!netActive.get()) return@post
      if (enabled) {
        startManDownOnEngineThread(appContext, handler)
      } else {
        runCatching { manDownMonitor?.stop() }
        manDownMonitor = null
      }
    }
  }

  /** True while the man-down monitor is sensing (diagnostics). */
  fun isManDownRunning(): Boolean = manDownMonitor != null

  /** "I'm OK": cancels a man-down countdown (ADR-042). */
  fun safetyImOk(context: Context) {
    SafetyNotifications.cancelPrealarm(context.applicationContext)
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post { manDownMonitor?.imOk() }
  }

  private fun startManDownOnEngineThread(appContext: Context, handler: Handler) {
    if (manDownMonitor != null) return
    val monitor = ManDownMonitor(appContext, handler, emit = { emitNetEvent(it) })
    if (monitor.start()) manDownMonitor = monitor
  }

  /** Battery saver (ADR-041): drops the low-latency Wi-Fi lock. Applies at once if online. */
  fun getPowerSaver(context: Context): Boolean = PowerSaverPrefs.get(context)

  fun setPowerSaver(context: Context, enabled: Boolean) {
    PowerSaverPrefs.set(context, enabled)
    synchronized(guard) { lockManager }?.setPowerSaver(enabled)
  }

  /** Whether the low-latency Wi-Fi lock is held now (diagnostics). */
  fun isWifiLockHeld(): Boolean = synchronized(guard) { lockManager }?.isWifiLockHeld() == true

  /** Current listen channel (ADR-038); null = every room. */
  fun getListenRoom(context: Context): Long? = ListenRoomPrefs.get(context)

  /**
   * Switches the listen/talk channel (ADR-038). Stops playing a channel that is no longer heard
   * and picks up a burst already in progress on the new one.
   */
  fun setListenRoom(context: Context, roomId: Long?) {
    ListenRoomPrefs.set(context, roomId)
    listenRoomId = roomId
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post {
      val core = engineCore ?: return@post
      if (!netActive.get()) return@post
      for (state in core.listRoomFloorStates()) {
        val room = state.config.roomId
        if (state.status.name != "RECEIVING") continue
        if (isHeardRoomOnEngineThread(room)) {
          audioPipelineOnEngineThread(handler).onStartPlayback(room)
        } else {
          audioPipeline?.onStopPlayback(room)
        }
      }
    }
  }

  private fun audioPipelineOnEngineThread(handler: Handler): AudioPipeline {
    audioPipeline?.let { return it }
    val created = AudioPipeline(
      postToEngine = { r -> handler.post(r) },
      sendFrame = { roomId, packet -> sendCapturedVoiceOnEngineThread(roomId, packet) },
      onRxPlayedOut = { roomId -> onRxPlayedOutOnEngineThread(roomId) },
      vox = voxHooks
    )
    audioPipeline = created
    return created
  }

  /** Hands-free talk (ADR-047): engine-thread hooks for the audio pipeline. */
  private val voxHooks = object : VoxHooks {
    override fun voxRoom(): Long? {
      val core = engineCore ?: return null
      val room = listenRoomId ?: return null
      return if (core.hasRoomKey(room)) room else null
    }

    override fun channelFree(roomId: Long): Boolean =
      engineCore?.getRoomFloorState(roomId)?.status == FloorStatus.IDLE

    override fun press(roomId: Long) {
      val res = pressOnEngineThread(roomId, null, requireRoomKey = true)
      if (res is NetActionResult.Err) Log.w("WtAudio", "vox press failed: ${res.reason}")
    }

    override fun release(roomId: Long) {
      releaseOnEngineThread(roomId)
    }
  }

  /** Saves the voice switches and applies them to a running engine (ADR-047). */
  fun setVoiceOptions(context: Context, options: VoiceOptions) {
    VoicePrefs.set(context, options)
    val handler = synchronized(guard) { engineHandler } ?: return
    handler.post {
      if (!netActive.get()) return@post
      val pipeline = audioPipelineOnEngineThread(handler)
      pipeline.setNoiseSuppression(options.noiseSuppression)
      pipeline.setVox(options.vox)
    }
  }

  /** A received burst played out: "over" beep, unless a new talk already started meanwhile. */
  private fun onRxPlayedOutOnEngineThread(roomId: Long) {
    if (!netActive.get()) return
    val status = engineCore?.getRoomFloorState(roomId)?.status?.name
    if (status == "IDLE") cuePlayer?.play(FloorCue.RX_OVER)
  }

  /** One encoded mic packet (posted from the capture thread). Sent only while still TALKING. */
  private fun sendCapturedVoiceOnEngineThread(roomId: Long, packet: ByteArray) {
    val core = engineCore ?: return
    if (!netActive.get()) return
    if (audioPipeline?.isCapturing(roomId) != true) return
    if (core.sendVoiceFrame(roomId, packet, monoClock.nowMs())) {
      voiceTxStats.recordSend(SystemClock.uptimeMillis(), 0L)
      val store = blackboxStoreRef
      if (blackboxOn && store != null) {
        val seq = blackboxTxSeq[roomId] ?: 0L
        blackboxTxSeq[roomId] = seq + 1
        store.packet(BurstDirection.TX, roomId, seq, System.currentTimeMillis(), packet)
      }
    }
  }

  /** The blackbox store (created on first use, also while the engine is stopped). */
  fun blackboxStore(context: Context): BlackboxStore {
    blackboxStoreRef?.let { return it }
    synchronized(guard) {
      blackboxStoreRef?.let { return it }
      val created = BlackboxStore(File(context.applicationContext.filesDir, "wt_blackbox"))
      blackboxStoreRef = created
      return created
    }
  }

  fun isBlackboxEnabled(context: Context): Boolean = BlackboxPrefs.enabled(context)

  /** Turning it off finishes any burst being recorded; recordings already made are kept. */
  fun setBlackboxEnabled(context: Context, enabled: Boolean) {
    BlackboxPrefs.setEnabled(context, enabled)
    blackboxOn = enabled
    if (!enabled) {
      val store = blackboxStore(context)
      val handler = synchronized(guard) { engineHandler }
      if (handler != null) {
        handler.post { store.endAll(System.currentTimeMillis()) }
      } else {
        store.endAll(System.currentTimeMillis())
      }
    }
  }

  private fun blackboxBeginOnEngineThread(direction: BurstDirection, roomId: Long, talker: ByteArray?) {
    val store = blackboxStoreRef ?: return
    if (!blackboxOn || talker == null) return
    if (direction == BurstDirection.TX) blackboxTxSeq[roomId] = 0L
    store.begin(direction, roomId, talker, System.currentTimeMillis())
  }

  private fun blackboxEndOnEngineThread(direction: BurstDirection, roomId: Long) {
    blackboxStoreRef?.end(direction, roomId, System.currentTimeMillis())
  }

  private fun stopSyntheticVoiceOnEngineThread(roomId: Long, handler: Handler) {
    val existing = syntheticVoiceRunnables.remove(roomId) ?: return
    handler.removeCallbacks(existing)
  }

  private fun stopAllSyntheticVoiceOnEngineThread(handler: Handler) {
    for (r in syntheticVoiceRunnables.values) {
      handler.removeCallbacks(r)
    }
    syntheticVoiceRunnables.clear()
  }

  private fun handleCoreSinkEventOnEngineThread(event: EngineSinkEvent) {
    val now = monoClock.nowMs()
    val handler = synchronized(guard) { engineHandler }
    when (event) {
      is EngineSinkEvent.PeerChanged -> {
        refreshNetSnapshotOnEngineThread()
        if (peersThrottler.shouldEmit(now)) {
          emitNetEvent(
            mapOf(
              "type" to "peers",
              "peers" to event.peers.map(::peerToMap),
              "tsMs" to System.currentTimeMillis()
            )
          )
        } else if (!peersTrailingPending && handler != null) {
          // Throttled: still deliver the latest table once the window ends, or a link close
          // right after another peer change (e.g. NSD lost) never reaches JS.
          peersTrailingPending = true
          handler.postDelayed({
            peersTrailingPending = false
            if (netActive.get()) {
              peersThrottler.shouldEmit(monoClock.nowMs())
              emitPeersNowOnEngineThread()
            }
          }, PEERS_THROTTLE_MS)
        }
      }
      is EngineSinkEvent.StartCapture -> if (isConsoleRoomOnEngineThread(event.roomId)) {
        // A console holds this channel: its browser sends the audio, the phone's mic stays off.
        consoleVoice?.onLocal("talking", event.roomId.toInt(), null)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "state")
      } else {
        if (handler != null) {
          voiceTxStats.startNewBurst()
          audioPipelineOnEngineThread(handler).onStartCapture(event.roomId)
        }
        BlackboxPlayer.stop()
        blackboxBeginOnEngineThread(BurstDirection.TX, event.roomId, localIdentity?.shortId)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "state")
      }
      is EngineSinkEvent.StopCapture -> {
        consoleVoice?.onLocal("stopped", event.roomId.toInt(), null)
        if (handler != null) stopSyntheticVoiceOnEngineThread(event.roomId, handler)
        audioPipeline?.onStopCapture(event.roomId)
        blackboxEndOnEngineThread(BurstDirection.TX, event.roomId)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "state")
      }
      is EngineSinkEvent.StartPlayback -> {
        blackboxBeginOnEngineThread(BurstDirection.RX, event.roomId, event.holderShortId)
        if (handler != null && isHeardRoomOnEngineThread(event.roomId)) {
          audioPipelineOnEngineThread(handler).onStartPlayback(event.roomId)
        }
        emitFloorEventIfPresentOnEngineThread(event.roomId, "state")
      }
      is EngineSinkEvent.StopPlayback -> {
        audioPipeline?.onStopPlayback(event.roomId)
        blackboxEndOnEngineThread(BurstDirection.RX, event.roomId)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "state")
      }
      is EngineSinkEvent.Busy -> {
        consoleVoice?.onLocal("busy", event.roomId.toInt(), ProtocolHelpers.bytesToHex(event.holderShortId))
        emitFloorEventIfPresentOnEngineThread(event.roomId, "busy")
      }
      is EngineSinkEvent.FloorLost -> {
        consoleVoice?.onLocal("lost", event.roomId.toInt(), ProtocolHelpers.bytesToHex(event.winnerShortId))
        if (handler != null) stopSyntheticVoiceOnEngineThread(event.roomId, handler)
        audioPipeline?.onStopCapture(event.roomId)
        blackboxEndOnEngineThread(BurstDirection.TX, event.roomId)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "floor_lost")
      }
      is EngineSinkEvent.Idle -> {
        consoleVoice?.onLocal("stopped", event.roomId.toInt(), null)
        if (handler != null) stopSyntheticVoiceOnEngineThread(event.roomId, handler)
        audioPipeline?.onStopCapture(event.roomId)
        blackboxEndOnEngineThread(BurstDirection.TX, event.roomId)
        blackboxEndOnEngineThread(BurstDirection.RX, event.roomId)
        emitFloorEventIfPresentOnEngineThread(event.roomId, "idle")
        refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
      }
      is EngineSinkEvent.VoicePayload -> {
        // Recorded for every channel with a key, heard or not (the blackbox keeps all traffic).
        if (blackboxOn) {
          blackboxStoreRef?.packet(BurstDirection.RX, event.roomId, event.seq, System.currentTimeMillis(), event.bytes)
        }
        // Audio never crosses the JS bridge: straight into the native jitter buffer.
        if (isHeardRoomOnEngineThread(event.roomId)) {
          audioPipeline?.onVoicePayload(event.roomId, event.seq, event.bytes)
        }
        // And to console browsers listening on this channel (ADR-053).
        consoleVoice?.onVoice(event.roomId.toInt(), event.seq, event.holderShortId, event.bytes)
      }
      is EngineSinkEvent.Stat -> {
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
    }
  }

  private fun emitPeersNowOnEngineThread() {
    val core = engineCore ?: return
    emitNetEvent(
      mapOf(
        "type" to "peers",
        "peers" to core.getPeersSnapshot().map(::peerToMap),
        "tsMs" to System.currentTimeMillis()
      )
    )
  }

  private fun emitFloorEventIfPresentOnEngineThread(roomId: Long, eventKind: String = "state") {
    val state = engineCore?.getRoomFloorState(roomId) ?: return
    val holderHex = state.holder?.let { ProtocolHelpers.bytesToHex(it.shortId) }
    val ts = System.currentTimeMillis()
    if (isHeardRoomOnEngineThread(roomId) &&
      floorCues.offer(roomId, state.status.name, eventKind, monoClock.nowMs())
    ) {
      // Play after the rest of this floor step's events (e.g. preempt = StopCapture + FloorLost).
      val handler = synchronized(guard) { engineHandler }
      val flush = Runnable { floorCues.flush()?.let { cue -> cuePlayer?.play(cue) } }
      if (handler == null || !handler.post(flush)) flush.run()
    }
    runCatching {
      Log.d(
        "WtEngine",
        "floor r=$roomId status=${state.status.name} holder=${holderHex ?: "-"} prio=${state.holder?.priority ?: -1} ev=$eventKind ts=$ts"
      )
    }
    emitNetEvent(
      mapOf(
        "type" to "floor",
        "roomId" to roomId,
        "status" to state.status.name,
        "holderShortIdHex" to holderHex,
        "priority" to state.holder?.priority,
        "event" to eventKind,
        "tsMs" to ts
      )
    )
  }

  private fun handleTcpManagerEventOnEngineThread(event: TcpManagerEvent) {
    val now = monoClock.nowMs()
    val wallTs = System.currentTimeMillis()
    when (event) {
      is TcpManagerEvent.LinkOpened -> {
        emitNetEvent(
          buildMap {
            put("type", "linkOpened")
            put("linkId", event.linkId)
            put("role", event.role)
            if (event.claimedPeerIdHex != null) {
              put("claimedPeerIdHex", event.claimedPeerIdHex)
            }
            put("tsMs", wallTs)
          }
        )
        if (event.role == "responder") {
          emitNetEvent(
            mapOf(
              "type" to "tcp_link",
              "action" to "accepted",
              "linkId" to event.linkId,
              "tsMs" to wallTs
            )
          )
        }
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
      is TcpManagerEvent.HandshakeFrame -> {
        emitNetEvent(
          mapOf(
            "type" to "linkHandshakeFrame",
            "linkId" to event.linkId,
            "frameHex" to ProtocolHelpers.bytesToHex(event.frame),
            "tsMs" to wallTs
          )
        )
      }
      is TcpManagerEvent.LinkEstablished -> {
        if (event.peerIdHex != null) {
          engineCore?.setPeerLinkOpen(event.peerIdHex, open = true, nowMs = now)
        }
        emitNetEvent(
          buildMap {
            put("type", "linkEstablished")
            put("linkId", event.linkId)
            if (event.peerIdHex != null) {
              put("peerIdHex", event.peerIdHex)
            }
            put("tsMs", wallTs)
          }
        )
        refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
      }
      is TcpManagerEvent.MessageReceived -> {
        // Tunnelled voice/floor on a hub link is handled here and never reaches JS (ADR-052).
        if (hubRelay?.onLinkMessage(event.linkId, event.message) == true) {
          return
        }
        emitNetEvent(
          mapOf(
            "type" to "linkMessage",
            "linkId" to event.linkId,
            "messageHex" to ProtocolHelpers.bytesToHex(event.message),
            "tsMs" to wallTs
          )
        )
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
      is TcpManagerEvent.LinkClosed -> {
        hubRelay?.removeLink(event.linkId)
        if (event.peerIdHex != null) {
          val replaced =
            event.reason == TcpLinkPolicy.REASON_DUPLICATE_LINK ||
              event.reason == TcpLinkPolicy.REASON_REPLACED_BY_NEWER_LINK
          // A replaced link's peer is alive on another link: keep its NSD entry. The old link
          // closes before its successor's LinkEstablished, so "link open" ends up true again.
          val clearNsd = event.wasEstablished && !replaced
          engineCore?.setPeerLinkOpen(
            event.peerIdHex,
            open = false,
            nowMs = now,
            clearNsdOnClose = clearNsd
          )
        }
        emitNetEvent(
          mapOf(
            "type" to "linkClosed",
            "linkId" to event.linkId,
            "reason" to event.reason,
            "tsMs" to wallTs
          )
        )
        emitNetEvent(
          mapOf(
            "type" to "tcp_link",
            "action" to "closed",
            "linkId" to event.linkId,
            "reason" to event.reason,
            "tsMs" to wallTs
          )
        )
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
      is TcpManagerEvent.LinkRejected -> {
        emitNetEvent(
          mapOf(
            "type" to "tcp_link",
            "action" to "rejected",
            "linkId" to "none",
            "reason" to event.reason,
            "tsMs" to wallTs
          )
        )
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
    }
  }

  private fun refreshNetSnapshotOnEngineThread() {
    val core = engineCore
    val udp = udpAdapter
    val tcp = tcpLinkManager
    val nsd = nsdAdapter
    val sched = tickScheduler
    if (!netActive.get() || core == null) {
      latestNetSnapshot = emptyNetSnapshot()
      return
    }
    latestNetSnapshot = mapOf(
      "running" to true,
      "discoveryActive" to (nsd?.isActive() == true),
      "udpPort" to (udp?.localPort() ?: 0),
      "tcpPort" to (tcp?.localPort() ?: 0),
      "boundAddress" to boundAddress,
      "instanceName" to nsd?.instanceName(),
      "schedulerWakeups" to (sched?.wakeupCount() ?: 0L),
      "peers" to core.getPeersSnapshot().map(::peerToMap),
      "floors" to core.listRoomFloorStates().map(::floorStateToMap),
      "voiceRxStats" to core.getVoiceRxStatsSnapshot().map(::voiceRxStatsToMap),
      "voiceTxStats" to voiceTxStatsToMap(voiceTxStats.snapshot()),
      "voiceRxAccounting" to voiceRxAccountingToMap(core.getVoiceRxAccountingSnapshot()),
      "audio" to audioPipeline?.statsMap(),
      "stats" to statsToMap(core.getStatsSnapshot()),
      "tcpStats" to tcpStatsToMap(tcp?.statsSnapshot() ?: emptyTcpStats())
    )
  }

  private fun refreshAndMaybeEmitStatsOnEngineThread(nowMs: Long, force: Boolean) {
    refreshNetSnapshotOnEngineThread()
    val core = engineCore ?: return
    val tcp = tcpLinkManager
    val sched = tickScheduler
    if (force || statsThrottler.shouldEmit(nowMs)) {
      emitNetEvent(
        mapOf(
          "type" to "stats",
          "stats" to statsToMap(core.getStatsSnapshot()),
          "tcpStats" to tcpStatsToMap(tcp?.statsSnapshot() ?: emptyTcpStats()),
          "voiceRxStats" to core.getVoiceRxStatsSnapshot().map(::voiceRxStatsToMap),
          "voiceTxStats" to voiceTxStatsToMap(voiceTxStats.snapshot()),
          "voiceRxAccounting" to voiceRxAccountingToMap(core.getVoiceRxAccountingSnapshot()),
          "audio" to audioPipeline?.statsMap(),
          "schedulerWakeups" to (sched?.wakeupCount() ?: 0L),
          "tsMs" to System.currentTimeMillis()
        )
      )
    }
  }

  private fun emitNetEvent(payload: Map<String, Any?>) {
    for (listener in netListeners) {
      runCatching { listener(payload) }
    }
  }

  private fun performStopOnEngineThread(
    appContext: Context,
    sm: EngineStateMachine,
    reason: String?
  ) {
    cancelStartTimeout()
    val outcome = sm.beginStop(reason)
    teardownNetworkOnEngineThread()

    val service = synchronized(guard) {
      activeService.also { activeService = null }
    }
    if (service != null) {
      service.stopForegroundAndSelf()
    } else {
      runCatching {
        appContext.stopService(Intent(appContext, EngineService::class.java))
      }
    }

    if (outcome != EngineStateMachine.BeginStopOutcome.ALREADY_STOPPED) {
      sm.finishStop(reason)
    }

    synchronized(guard) {
      quitEngineThreadLocked()
    }
    resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
    resolveStopCallbacks()
  }

  private fun failStartOnEngineThread(
    sm: EngineStateMachine,
    reason: EngineErrorReason,
    message: String
  ) {
    cancelStartTimeout()
    teardownNetworkOnEngineThread()
    val transitioned = sm.failStart(reason, message)
    if (!transitioned) {
      sm.emitError(reason.code, message)
    }
    val service = synchronized(guard) {
      activeService.also { activeService = null }
    }
    service?.stopForegroundAndSelf()
    synchronized(guard) {
      if (sm.snapshot().state == EngineState.STOPPED) {
        quitEngineThreadLocked()
      }
    }
    resolveStartCallbacks(StartResult.Failure(reason))
  }

  private fun scheduleStartTimeoutLocked(handler: Handler, sm: EngineStateMachine) {
    startTimeoutRunnable?.let { handler.removeCallbacks(it) }
    val timeout = Runnable {
      if (sm.snapshot().state == EngineState.STARTING) {
        failStartOnEngineThread(
          sm = sm,
          reason = EngineErrorReason.SERVICE_START_FAILED,
          message = "Timed out waiting for EngineService foreground start"
        )
      }
    }
    startTimeoutRunnable = timeout
    handler.postDelayed(timeout, START_TIMEOUT_MS)
  }

  private fun cancelStartTimeout() {
    synchronized(guard) {
      val runnable = startTimeoutRunnable ?: return
      startTimeoutRunnable = null
      engineHandler?.removeCallbacks(runnable)
    }
  }

  private fun ensureStateMachine(appContext: Context): EngineStateMachine {
    synchronized(guard) {
      stateMachine?.let { return it }
      val locks = LockManager(appContext)
      lockManager = locks
      val created = EngineStateMachine(lockSet = locks)
      created.addListener { event ->
        for (listener in externalListeners) {
          runCatching { listener(event) }
        }
      }
      stateMachine = created
      return created
    }
  }

  private fun ensureEngineHandlerLocked(): Handler {
    val existingHandler = engineHandler
    val existingThread = engineThread
    if (existingHandler != null && existingThread != null && existingThread.isAlive) {
      return existingHandler
    }
    val thread = HandlerThread(ENGINE_THREAD_NAME).apply { start() }
    val handler = Handler(thread.looper)
    engineThread = thread
    engineHandler = handler
    return handler
  }

  private fun quitEngineThreadLocked() {
    val runnable = startTimeoutRunnable
    if (runnable != null) {
      engineHandler?.removeCallbacks(runnable)
      startTimeoutRunnable = null
    }
    val thread = engineThread
    engineThread = null
    engineHandler = null
    thread?.quitSafely()
  }

  private fun resolveStartCallbacks(result: StartResult) {
    val callbacks = synchronized(guard) {
      if (pendingStartCallbacks.isEmpty()) return
      val copy = pendingStartCallbacks.toList()
      pendingStartCallbacks.clear()
      copy
    }
    callbacks.forEach { cb -> runCatching { cb(result) } }
  }

  private fun resolveStopCallbacks() {
    val callbacks = synchronized(guard) {
      if (pendingStopCallbacks.isEmpty()) return
      val copy = pendingStopCallbacks.toList()
      pendingStopCallbacks.clear()
      copy
    }
    callbacks.forEach { cb -> runCatching { cb() } }
  }

  private fun decodeFixedHex(hex: String, expectedBytes: Int): ByteArray? {
    if (hex.length != expectedBytes * 2) {
      return null
    }
    return try {
      ProtocolHelpers.hexToBytes(hex)
    } catch (_: Throwable) {
      null
    }
  }

  private fun decodeArbitraryHex(hex: String): ByteArray? {
    if (hex.isEmpty()) {
      return ByteArray(0)
    }
    if ((hex.length and 1) != 0) {
      return null
    }
    return try {
      ProtocolHelpers.hexToBytes(hex)
    } catch (_: Throwable) {
      null
    }
  }

  private fun peerToMap(p: PeerEntry): Map<String, Any?> = mapOf(
    "peerIdHex" to p.peerIdHex,
    "shortIdHex" to p.shortIdHex,
    "ip" to p.ip,
    "udpPort" to p.udpPort,
    "tcpPort" to p.tcpPort,
    "authenticated" to p.authenticated,
    "nsdPresent" to p.nsdPresent,
    "linkOpen" to p.linkOpen,
    "shortIdCollision" to p.shortIdCollision,
    "lastSeenMs" to p.lastSeenMs
  )

  private fun floorStateToMap(f: FloorState): Map<String, Any?> = mapOf(
    "roomId" to f.config.roomId,
    "status" to f.status.name,
    "holderShortIdHex" to f.holder?.let { ProtocolHelpers.bytesToHex(it.shortId) },
    "priority" to f.holder?.priority
  )

  private fun voiceRxStatsToMap(v: VoiceRxSenderStatsSnapshot): Map<String, Any?> = mapOf(
    "roomId" to v.roomId,
    "senderShortIdHex" to v.senderShortIdHex,
    "framesReceived" to v.framesReceived,
    "seqGaps" to v.seqGaps,
    "interArrivalMeanMs" to v.interArrivalMeanMs,
    "interArrivalP95Ms" to v.interArrivalP95Ms,
    "interArrivalMaxMs" to v.interArrivalMaxMs
  )

  private fun voiceTxStatsToMap(v: VoiceTxStatsSnapshot): Map<String, Any?> = mapOf(
    "framesSent" to v.framesSent,
    "intervalMeanMs" to v.intervalMeanMs,
    "intervalP95Ms" to v.intervalP95Ms,
    "intervalMaxMs" to v.intervalMaxMs,
    "lateCount" to v.lateCount
  )

  private fun voiceRxAccountingToMap(a: VoiceRxAccountingSnapshot): Map<String, Any?> = mapOf(
    "framesReceived" to a.framesReceived,
    "framesForwarded" to a.framesForwarded,
    "dropsByReason" to a.dropsByReason
  )

  private fun statsToMap(s: EngineStatsSnapshot): Map<String, Any?> = mapOf(
    "rxOk" to s.rxOk,
    "rxDropped" to s.rxDropped,
    "txVoicePackets" to s.txVoicePackets,
    "txFloorPackets" to s.txFloorPackets,
    "txDatagramsSent" to s.txDatagramsSent,
    "txSendErrors" to s.txSendErrors,
    "txNoKeyDrops" to s.txNoKeyDrops,
    "addressMismatches" to s.addressMismatches,
    "sessionRotations" to s.sessionRotations,
    "peerCount" to s.peerCount,
    "replayTableSize" to s.replayTableSize,
    "subkeyCacheSize" to s.subkeyCacheSize
  )

  private fun tcpStatsToMap(t: TcpStatsSnapshot): Map<String, Any?> = mapOf(
    "activeLinks" to t.activeLinks,
    "handshakeLinks" to t.handshakeLinks,
    "establishedLinks" to t.establishedLinks,
    "acceptedTotal" to t.acceptedTotal,
    "outboundTotal" to t.outboundTotal,
    "rejectedLinkCap" to t.rejectedLinkCap,
    "rejectedHandshakeCap" to t.rejectedHandshakeCap,
    "duplicateLinksClosed" to t.duplicateLinksClosed,
    "closedFatal" to t.closedFatal,
    "closedTimeout" to t.closedTimeout,
    "framesAssembled" to t.framesAssembled,
    "messagesSent" to t.messagesSent,
    "messagesReceived" to t.messagesReceived
  )

  private fun emptyTcpStats(): TcpStatsSnapshot = TcpStatsSnapshot(
    activeLinks = 0,
    handshakeLinks = 0,
    establishedLinks = 0,
    acceptedTotal = 0L,
    outboundTotal = 0L,
    rejectedLinkCap = 0L,
    rejectedHandshakeCap = 0L,
    duplicateLinksClosed = 0L,
    closedFatal = 0L,
    closedTimeout = 0L,
    framesAssembled = 0L,
    messagesSent = 0L,
    messagesReceived = 0L
  )

  private fun emptyNetSnapshot(): Map<String, Any?> = mapOf(
    "running" to false,
    "discoveryActive" to false,
    "udpPort" to 0,
    "tcpPort" to 0,
    "boundAddress" to null,
    "instanceName" to null,
    "schedulerWakeups" to 0L,
    "peers" to emptyList<Map<String, Any?>>(),
    "floors" to emptyList<Map<String, Any?>>(),
    "voiceRxStats" to emptyList<Map<String, Any?>>(),
    "voiceTxStats" to mapOf(
      "framesSent" to 0L,
      "intervalMeanMs" to 0.0,
      "intervalP95Ms" to 0.0,
      "intervalMaxMs" to 0.0,
      "lateCount" to 0L
    ),
    "voiceRxAccounting" to mapOf(
      "framesReceived" to 0L,
      "framesForwarded" to 0L,
      "dropsByReason" to emptyMap<String, Long>()
    ),
    "stats" to mapOf(
      "rxOk" to 0L,
      "rxDropped" to emptyMap<String, Long>(),
      "txVoicePackets" to 0L,
      "txFloorPackets" to 0L,
      "txDatagramsSent" to 0L,
      "txSendErrors" to 0L,
      "txNoKeyDrops" to 0L,
      "addressMismatches" to 0L,
      "sessionRotations" to 0L,
      "peerCount" to 0,
      "replayTableSize" to 0,
      "subkeyCacheSize" to 0
    ),
    "tcpStats" to tcpStatsToMap(emptyTcpStats())
  )
}
