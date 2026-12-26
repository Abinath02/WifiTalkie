package com.abinath.wifitalkie.wtengine.engine.android

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager
import com.abinath.wifitalkie.wtengine.engine.core.LockSet

class LockManager(context: Context) : LockSet {
  companion object {
    const val WAKE_LOCK_TAG = "wt:engine"
    const val WIFI_LOCK_TAG = "wt:wifi"
    const val MULTICAST_LOCK_TAG = "wt:mcast"

    /**
     * 4-hour safety timeout on PARTIAL_WAKE_LOCK to bound accidental battery drain. The engine
     * renews it while it is online (ADR-072).
     */
    const val WAKE_LOCK_TIMEOUT_MS = 4L * 60L * 60L * 1000L
  }

  private val appContext = context.applicationContext
  private val lock = Any()

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var held = false
  /** Battery saver (ADR-041): skip the low-latency Wi-Fi lock. */
  private var powerSaver = PowerSaverPrefs.get(appContext)

  override fun acquire() {
    synchronized(lock) {
      try {
        val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (powerManager != null) {
          val wl = wakeLock ?: powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            WAKE_LOCK_TAG
          ).apply {
            setReferenceCounted(false)
          }.also { wakeLock = it }
          if (!wl.isHeld) {
            wl.acquire(WAKE_LOCK_TIMEOUT_MS)
          }
        }

        val wifiManager = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        if (wifiManager != null) {
          if (!powerSaver) {
            acquireWifiLockLocked(wifiManager)
          }

          val mcl = multicastLock ?: wifiManager.createMulticastLock(MULTICAST_LOCK_TAG).apply {
            setReferenceCounted(false)
          }.also { multicastLock = it }
          if (!mcl.isHeld) {
            mcl.acquire()
          }
        }
        held = true
      } catch (t: Throwable) {
        releaseLocked()
        throw t
      }
    }
  }

  /** Starts the timeout of the wake lock again. Without it a phone slept after four hours. */
  fun renew() {
    synchronized(lock) {
      if (held) runCatching { wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS) }
    }
  }

  /** Applies battery saver at once while the locks are held, else at the next acquire. */
  fun setPowerSaver(enabled: Boolean) {
    synchronized(lock) {
      powerSaver = enabled
      if (!held) return
      if (enabled) {
        runCatching { wifiLock?.let { if (it.isHeld) it.release() } }
      } else {
        val wifiManager = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        if (wifiManager != null) runCatching { acquireWifiLockLocked(wifiManager) }
      }
    }
  }

  /** True while the low-latency Wi-Fi lock is held (for tests and diagnostics). */
  fun isWifiLockHeld(): Boolean = synchronized(lock) { wifiLock?.isHeld == true }

  private fun acquireWifiLockLocked(wifiManager: WifiManager) {
    val wfl = wifiLock ?: createWifiLockCompat(wifiManager).apply {
      setReferenceCounted(false)
    }.also { wifiLock = it }
    if (!wfl.isHeld) {
      wfl.acquire()
    }
  }

  override fun release() {
    synchronized(lock) {
      releaseLocked()
    }
  }

  private fun createWifiLockCompat(wifiManager: WifiManager): WifiManager.WifiLock {
    val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      WifiManager.WIFI_MODE_FULL_LOW_LATENCY
    } else {
      @Suppress("DEPRECATION")
      WifiManager.WIFI_MODE_FULL_HIGH_PERF
    }
    return wifiManager.createWifiLock(mode, WIFI_LOCK_TAG)
  }

  private fun releaseLocked() {
    held = false
    runCatching {
      wakeLock?.let { if (it.isHeld) it.release() }
    }
    wakeLock = null

    runCatching {
      wifiLock?.let { if (it.isHeld) it.release() }
    }
    wifiLock = null

    runCatching {
      multicastLock?.let { if (it.isHeld) it.release() }
    }
    multicastLock = null
  }
}
