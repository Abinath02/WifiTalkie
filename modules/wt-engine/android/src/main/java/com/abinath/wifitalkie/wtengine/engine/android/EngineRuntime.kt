package com.abinath.wifitalkie.wtengine.engine.android

import android.app.ForegroundServiceStartNotAllowedException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import androidx.core.content.ContextCompat
import com.abinath.wifitalkie.wtengine.engine.android.net.EventThrottler
import com.abinath.wifitalkie.wtengine.engine.android.net.NsdAdapter
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpLinkEvent
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpLinkManager
import com.abinath.wifitalkie.wtengine.engine.android.net.TcpStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.android.net.TickScheduler
import com.abinath.wifitalkie.wtengine.engine.android.net.UdpAdapter
import com.abinath.wifitalkie.wtengine.engine.android.net.WifiNetworkBinder
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.EngineEvent
import com.abinath.wifitalkie.wtengine.engine.core.EngineState
import com.abinath.wifitalkie.wtengine.engine.core.EngineStateMachine
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorState
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryCodec
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineCore
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineRandom
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSink
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSinkEvent
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineStatsSnapshot
import com.abinath.wifitalkie.wtengine.engine.core.net.PeerEntry
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

object EngineRuntime {
  private const val START_TIMEOUT_MS = 5_000L
  private const val ENGINE_THREAD_NAME = "wt-engine"
  private const val STATS_THROTTLE_MS = 500L // at most 2/sec
  private const val PEERS_THROTTLE_MS = 250L

  sealed class StartResult {
    data object Success : StartResult()
    data class Failure(val reason: EngineErrorReason) : StartResult()
  }

  sealed class NetActionResult {
    data object Ok : NetActionResult()
    data class Err(val reason: String) : NetActionResult()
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
  private var boundAddress: String? = null
  private var statsThrottler = EventThrottler(STATS_THROTTLE_MS)
  private var peersThrottler = EventThrottler(PEERS_THROTTLE_MS)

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
      onComplete()
      return
    }
    handler.post {
      runCatching {
        nsdAdapter?.stop()
        refreshNetSnapshotOnEngineThread()
      }
      onComplete()
    }
  }

  fun devPttDown(roomId: Long, priority: Int?, onComplete: (NetActionResult) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    if (localIdentity == null) {
      return onComplete(NetActionResult.Err("IDENTITY_NOT_SET"))
    }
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
      onComplete(NetActionResult.Ok)
    }
  }

  fun devPttUp(roomId: Long, onComplete: (NetActionResult) -> Unit) {
    val handler = synchronized(guard) { engineHandler }
    if (handler == null || !netActive.get()) {
      return onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
    }
    handler.post {
      val core = engineCore
      if (core == null || !netActive.get()) {
        onComplete(NetActionResult.Err("ENGINE_NOT_RUNNING"))
        return@post
      }
      val now = monoClock.nowMs()
      core.pttUp(roomId, now)
      tickScheduler?.reschedule()
      emitFloorEventIfPresentOnEngineThread(roomId)
      refreshAndMaybeEmitStatsOnEngineThread(now, force = true)
      onComplete(NetActionResult.Ok)
    }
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

  fun onServiceTaskRemoved(service: EngineService) {
    requestStop(service.applicationContext, reason = "task_removed")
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
    boundAddress = wifiBinding.localIpv4
    statsThrottler.reset()
    peersThrottler.reset()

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
      sink = sink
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
      onLinkEvent = { ev ->
        handler.post {
          if (!netActive.get()) return@post
          emitTcpLinkEventOnEngineThread(ev)
          refreshAndMaybeEmitStatsOnEngineThread(monoClock.nowMs(), force = false)
        }
      }
    )

    val nsd = NsdAdapter(
      context = appContext,
      engineHandler = handler,
      onPeerResolved = { record, ip ->
        if (!netActive.get()) return@NsdAdapter
        val now = monoClock.nowMs()
        coreRef.onPeerDiscovered(record, ip, now)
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

    engineCore = coreRef
    udpAdapter = udp
    tcpLinkManager = tcp
    nsdAdapter = nsd
    tickScheduler = scheduler
    netActive.set(true)
    refreshNetSnapshotOnEngineThread()
    return true
  }

  private fun teardownNetworkOnEngineThread() {
    if (!netActive.compareAndSet(true, false)) {
      latestNetSnapshot = emptyNetSnapshot()
      return
    }
    val scheduler = tickScheduler
    val nsd = nsdAdapter
    val tcp = tcpLinkManager
    val udp = udpAdapter
    val core = engineCore

    tickScheduler = null
    nsdAdapter = null
    tcpLinkManager = null
    udpAdapter = null
    engineCore = null
    boundAddress = null

    runCatching { scheduler?.cancel() }
    runCatching { nsd?.stop() }
    runCatching { tcp?.stop() }
    runCatching { udp?.stop() }
    runCatching { core?.clearKeys() }

    latestNetSnapshot = emptyNetSnapshot()
  }

  private fun handleCoreSinkEventOnEngineThread(event: EngineSinkEvent) {
    val now = monoClock.nowMs()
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
        }
      }
      is EngineSinkEvent.StartCapture -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.StopCapture -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.StartPlayback -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.StopPlayback -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.Busy -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.FloorLost -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.Idle -> emitFloorEventIfPresentOnEngineThread(event.roomId)
      is EngineSinkEvent.VoicePayload -> {
        // Audio never crosses the JS bridge (Step 5d consumes this natively).
      }
      is EngineSinkEvent.Stat -> {
        refreshAndMaybeEmitStatsOnEngineThread(now, force = false)
      }
    }
  }

  private fun emitFloorEventIfPresentOnEngineThread(roomId: Long) {
    val state = engineCore?.getRoomFloorState(roomId) ?: return
    emitNetEvent(
      mapOf(
        "type" to "floor",
        "roomId" to roomId,
        "status" to state.status.name,
        "holderShortIdHex" to state.holder?.let { ProtocolHelpers.bytesToHex(it.shortId) },
        "priority" to state.holder?.priority,
        "tsMs" to System.currentTimeMillis()
      )
    )
  }

  private fun emitTcpLinkEventOnEngineThread(event: TcpLinkEvent) {
    emitNetEvent(
      buildMap {
        put("type", "tcp_link")
        put("action", event.action)
        put("linkId", event.linkId)
        if (event.reason != null) {
          put("reason", event.reason)
        }
        put("tsMs", System.currentTimeMillis())
      }
    )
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
      val created = EngineStateMachine(lockSet = LockManager(appContext))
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

  private fun peerToMap(p: PeerEntry): Map<String, Any?> = mapOf(
    "peerIdHex" to p.peerIdHex,
    "shortIdHex" to p.shortIdHex,
    "ip" to p.ip,
    "udpPort" to p.udpPort,
    "tcpPort" to p.tcpPort,
    "authenticated" to p.authenticated,
    "shortIdCollision" to p.shortIdCollision,
    "lastSeenMs" to p.lastSeenMs
  )

  private fun floorStateToMap(f: FloorState): Map<String, Any?> = mapOf(
    "roomId" to f.config.roomId,
    "status" to f.status.name,
    "holderShortIdHex" to f.holder?.let { ProtocolHelpers.bytesToHex(it.shortId) },
    "priority" to f.holder?.priority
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
    "acceptedTotal" to t.acceptedTotal,
    "rejectedLinkCap" to t.rejectedLinkCap,
    "rejectedHandshakeCap" to t.rejectedHandshakeCap,
    "closedFatal" to t.closedFatal,
    "closedTimeout" to t.closedTimeout,
    "framesAssembled" to t.framesAssembled
  )

  private fun emptyTcpStats(): TcpStatsSnapshot = TcpStatsSnapshot(
    activeLinks = 0,
    handshakeLinks = 0,
    acceptedTotal = 0L,
    rejectedLinkCap = 0L,
    rejectedHandshakeCap = 0L,
    closedFatal = 0L,
    closedTimeout = 0L,
    framesAssembled = 0L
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
