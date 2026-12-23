package com.abinath.wifitalkie.wtengine.engine.android.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import androidx.annotation.RequiresApi
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryCodec
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryDecodeResult
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryRecord
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.Executor

/**
 * Android NsdManager adapter for "_wifitalkie._tcp" service registration, browsing, and resolution.
 *
 * - Uses public NsdServiceInfo.setAttribute(String, String) and getAttributes().
 * - API 34+: uses NsdManager.registerServiceInfoCallback + NsdServiceInfo.getHostAddresses()
 *   and tracks every callback so stop() unregisters all of them without leaks.
 * - API 24-33: uses legacy resolveService behind NsdResolveQueue (1 active resolve at a time,
 *   bounded backoff retries on FAILURE_ALREADY_ACTIVE). Android never answers a resolve for a
 *   phone that vanished (killed app, empty battery) and refuses every other one meanwhile, so
 *   such a resolve is given up and the next one gets a new NsdManager.
 * - All state mutations and peer callbacks execute on `engineHandler`.
 */
class NsdAdapter(
  context: Context,
  private val engineHandler: Handler,
  private val onPeerResolved: (record: DiscoveryRecord, ip: String, instanceChanged: Boolean) -> Unit,
  private val onPeerLost: (peerIdHex: String) -> Unit = {},
  private val onError: (code: String, message: String) -> Unit
) {
  companion object {
    const val MAX_ACTIVE_INFO_CALLBACKS: Int = 64
    const val RESOLVE_TIMEOUT_MS: Long = 8_000L
  }

  private val appContext = context.applicationContext
  private val nsdManager: NsdManager? =
    appContext.getSystemService(Context.NSD_SERVICE) as? NsdManager

  /** Only for legacy resolves; replaced when one is stuck. */
  private var resolver: NsdManager? = nsdManager
  private val engineExecutor = Executor { runnable -> engineHandler.post(runnable) }

  private var active = false
  private var requestedInstanceName: String? = null
  private var registeredInstanceName: String? = null

  private var registrationListener: NsdManager.RegistrationListener? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null

  // API 34+ tracked ServiceInfoCallbacks keyed by discovered serviceName
  private val infoCallbacks = LinkedHashMap<String, Any>()

  // API < 34 strict single-in-flight resolve queue + pending retry runnables
  private val resolveQueue = NsdResolveQueue<NsdServiceInfo>(keyOf = { it.serviceName })
  private val pendingRetryRunnables = mutableListOf<Runnable>()

  // Tracks serviceName <-> peerIdHex so onServiceLost notifies PeerTable and instance restarts are detected
  private val serviceNameToPeerId = LinkedHashMap<String, String>()
  private val peerIdToServiceName = LinkedHashMap<String, String>()

  fun isActive(): Boolean = active

  fun instanceName(): String? = registeredInstanceName ?: requestedInstanceName

  fun start(record: DiscoveryRecord, instanceName: String): Boolean {
    if (active) {
      return true
    }
    val mgr = nsdManager
    if (mgr == null) {
      onError("NSD_UNAVAILABLE", "NsdManager system service is unavailable")
      return false
    }

    requestedInstanceName = instanceName
    registeredInstanceName = null
    active = true

    val encodedAttrs = DiscoveryCodec.encode(record)
    val serviceInfo = NsdServiceInfo().apply {
      serviceName = instanceName
      serviceType = DiscoveryCodec.SERVICE_TYPE
      port = record.tcpPort
      for ((k, v) in encodedAttrs) {
        setAttribute(k, String(v, Charsets.US_ASCII))
      }
    }

    val regListener = object : NsdManager.RegistrationListener {
      override fun onServiceRegistered(info: NsdServiceInfo) {
        engineHandler.post {
          if (active) {
            registeredInstanceName = info.serviceName
          }
        }
      }

      override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
        engineHandler.post {
          onError("NSD_REGISTER_FAILED", "NSD registration failed (code $errorCode)")
        }
      }

      override fun onServiceUnregistered(info: NsdServiceInfo) {
        // Expected on stop()
      }

      override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) {
        engineHandler.post {
          onError("NSD_UNREGISTER_FAILED", "NSD unregistration failed (code $errorCode)")
        }
      }
    }

    val discListener = object : NsdManager.DiscoveryListener {
      override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
        engineHandler.post {
          onError("NSD_DISCOVERY_FAILED", "NSD start discovery failed (code $errorCode)")
        }
      }

      override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
        // Ignore teardown noise
      }

      override fun onDiscoveryStarted(regType: String) {
        // Active
      }

      override fun onDiscoveryStopped(serviceType: String) {
        // Stopped
      }

      override fun onServiceFound(serviceInfo: NsdServiceInfo) {
        engineHandler.post {
          if (!active) return@post
          handleServiceFoundOnEngineThread(mgr, serviceInfo)
        }
      }

      override fun onServiceLost(serviceInfo: NsdServiceInfo) {
        engineHandler.post {
          handleServiceLostOnEngineThread(mgr, serviceInfo.serviceName)
        }
      }
    }

    registrationListener = regListener
    discoveryListener = discListener

    return try {
      mgr.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, regListener)
      mgr.discoverServices(DiscoveryCodec.SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discListener)
      true
    } catch (t: Throwable) {
      stop()
      onError("DISCOVERY_START_FAILED", t.message ?: "NSD start threw exception")
      false
    }
  }

  fun stop() {
    val mgr = nsdManager
    active = false

    for (r in pendingRetryRunnables) {
      engineHandler.removeCallbacks(r)
    }
    pendingRetryRunnables.clear()
    resolveQueue.clear()

    if (mgr != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      unregisterAllInfoCallbacksApi34(mgr)
    }
    infoCallbacks.clear()
    serviceNameToPeerId.clear()
    peerIdToServiceName.clear()

    val disc = discoveryListener
    discoveryListener = null
    if (mgr != null && disc != null) {
      runCatching { mgr.stopServiceDiscovery(disc) }
    }

    val reg = registrationListener
    registrationListener = null
    if (mgr != null && reg != null) {
      runCatching { mgr.unregisterService(reg) }
    }

    requestedInstanceName = null
    registeredInstanceName = null
  }

  private fun handleServiceFoundOnEngineThread(mgr: NsdManager, info: NsdServiceInfo) {
    val name = info.serviceName ?: return
    if (name == requestedInstanceName || name == registeredInstanceName) {
      return
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      registerInfoCallbackApi34(mgr, info, name)
    } else {
      val next = resolveQueue.enqueue(info)
      if (next != null) {
        startLegacyResolve(mgr, next)
      }
    }
  }

  private fun handleServiceLostOnEngineThread(mgr: NsdManager, serviceName: String?) {
    if (serviceName == null) return
    val stuck = resolveQueue.activeKey() == serviceName
    val next = resolveQueue.remove(serviceName)
    if (stuck) renewResolver()
    if (next != null) startLegacyResolve(mgr, next)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      unregisterSingleInfoCallbackApi34(mgr, serviceName)
    }
    val lostPeerId = serviceNameToPeerId.remove(serviceName)
    if (lostPeerId != null && peerIdToServiceName[lostPeerId] == serviceName) {
      peerIdToServiceName.remove(lostPeerId)
      if (active) {
        onPeerLost(lostPeerId)
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private fun registerInfoCallbackApi34(mgr: NsdManager, info: NsdServiceInfo, name: String) {
    if (infoCallbacks.containsKey(name) || infoCallbacks.size >= MAX_ACTIVE_INFO_CALLBACKS) {
      return
    }
    val callback = object : NsdManager.ServiceInfoCallback {
      override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
        infoCallbacks.remove(name)
      }

      override fun onServiceUpdated(updated: NsdServiceInfo) {
        if (!active) return
        val ip = selectIpv4(updated.hostAddresses) ?: return
        deliverDecoded(updated, ip)
      }

      override fun onServiceLost() {
        val lostPeerId = serviceNameToPeerId.remove(name)
        if (lostPeerId != null && peerIdToServiceName[lostPeerId] == name) {
          peerIdToServiceName.remove(lostPeerId)
          if (active) {
            onPeerLost(lostPeerId)
          }
        }
      }

      override fun onServiceInfoCallbackUnregistered() {
        infoCallbacks.remove(name)
      }
    }
    infoCallbacks[name] = callback
    runCatching {
      mgr.registerServiceInfoCallback(info, engineExecutor, callback)
    }.onFailure {
      infoCallbacks.remove(name)
    }
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private fun unregisterSingleInfoCallbackApi34(mgr: NsdManager, name: String) {
    val cb = infoCallbacks.remove(name) as? NsdManager.ServiceInfoCallback ?: return
    runCatching { mgr.unregisterServiceInfoCallback(cb) }
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private fun unregisterAllInfoCallbacksApi34(mgr: NsdManager) {
    val copy = infoCallbacks.values.toList()
    infoCallbacks.clear()
    serviceNameToPeerId.clear()
    peerIdToServiceName.clear()
    for (item in copy) {
      val cb = item as? NsdManager.ServiceInfoCallback ?: continue
      runCatching { mgr.unregisterServiceInfoCallback(cb) }
    }
  }

  /** A new context brings its own NsdManager, which the system treats as another client. */
  private fun renewResolver() {
    resolver = runCatching {
      appContext.createConfigurationContext(appContext.resources.configuration)
        .getSystemService(Context.NSD_SERVICE) as? NsdManager
    }.getOrNull() ?: nsdManager
  }

  private fun giveUpLater(mgr: NsdManager, task: NsdResolveQueue.ResolveTask<NsdServiceInfo>) {
    lateinit var giveUp: Runnable
    giveUp = Runnable {
      pendingRetryRunnables.remove(giveUp)
      if (!active || !resolveQueue.isActive(task)) return@Runnable
      val next = resolveQueue.remove(task.key)
      renewResolver()
      if (next != null) startLegacyResolve(mgr, next)
    }
    pendingRetryRunnables.add(giveUp)
    engineHandler.postDelayed(giveUp, RESOLVE_TIMEOUT_MS)
  }

  @Suppress("DEPRECATION")
  private fun startLegacyResolve(mgr: NsdManager, task: NsdResolveQueue.ResolveTask<NsdServiceInfo>) {
    if (!active) return
    giveUpLater(mgr, task)
    val listener = object : NsdManager.ResolveListener {
      override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
        engineHandler.post {
          if (!active) return@post
          val retryable = errorCode == NsdManager.FAILURE_ALREADY_ACTIVE
          val (outcome, nextTask) = resolveQueue.onFailed(task.key, retryable)
          if (outcome is NsdResolveQueue.FailureOutcome.RetryAfter) {
            lateinit var retryRunnable: Runnable
            retryRunnable = Runnable {
              pendingRetryRunnables.remove(retryRunnable)
              if (!active) return@Runnable
              val startNow = resolveQueue.enqueueRetry(outcome.task)
              if (startNow != null) {
                startLegacyResolve(mgr, startNow)
              }
            }
            pendingRetryRunnables.add(retryRunnable)
            engineHandler.postDelayed(retryRunnable, outcome.delayMs)
          }
          if (nextTask != null) {
            startLegacyResolve(mgr, nextTask)
          }
        }
      }

      override fun onServiceResolved(resolved: NsdServiceInfo) {
        engineHandler.post {
          if (!active) return@post
          val host = resolved.host
          val ip = if (host is Inet4Address) host.hostAddress else null
          if (ip != null) {
            deliverDecoded(resolved, ip)
          }
          val nextTask = resolveQueue.onResolved(task.key)
          if (nextTask != null) {
            startLegacyResolve(mgr, nextTask)
          }
        }
      }
    }

    runCatching {
      (resolver ?: mgr).resolveService(task.item, listener)
    }.onFailure {
      val (_, nextTask) = resolveQueue.onFailed(task.key, retryable = false)
      if (nextTask != null) {
        startLegacyResolve(mgr, nextTask)
      }
    }
  }

  private fun deliverDecoded(info: NsdServiceInfo, ip: String) {
    val attrs: Map<String, ByteArray?> = info.attributes
    val decoded = DiscoveryCodec.decode(attrs)
    if (decoded is DiscoveryDecodeResult.Ok) {
      val peerIdHex = decoded.record.peerIdHex
      val svcName = info.serviceName
      var instanceChanged = false
      if (!svcName.isNullOrEmpty()) {
        val prevName = peerIdToServiceName[peerIdHex]
        if (prevName != null && prevName != svcName) {
          instanceChanged = true
          serviceNameToPeerId.remove(prevName)
        }
        peerIdToServiceName[peerIdHex] = svcName
        serviceNameToPeerId[svcName] = peerIdHex
      }
      onPeerResolved(decoded.record, ip, instanceChanged)
    }
  }

  private fun selectIpv4(addresses: List<InetAddress>): String? {
    for (addr in addresses) {
      if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
        return addr.hostAddress
      }
    }
    return null
  }
}
