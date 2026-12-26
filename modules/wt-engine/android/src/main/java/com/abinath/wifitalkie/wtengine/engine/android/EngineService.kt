package com.abinath.wifitalkie.wtengine.engine.android

import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason

class EngineService : Service() {
  companion object {
    const val ACTION_START = "com.abinath.wifitalkie.wtengine.ACTION_START"
    const val ACTION_STOP = "com.abinath.wifitalkie.wtengine.ACTION_STOP"
    /** Man-down countdown answered from the notification (ADR-042). */
    const val ACTION_IM_OK = "com.abinath.wifitalkie.wtengine.ACTION_IM_OK"
    const val EXTRA_NOTIFICATION_TITLE = "notificationTitle"
    const val EXTRA_NOTIFICATION_TEXT = "notificationText"
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null) {
      // Android ended the app and started only this service again (ADR-072).
      if (!EngineRuntime.isStopped()) return START_STICKY
      OfflineNotice.check(this)
      stopSelf(startId)
      return START_NOT_STICKY
    }

    if (intent.action == ACTION_IM_OK) {
      EngineRuntime.safetyImOk(applicationContext)
      // Only stop if this start did not find the engine running in the foreground.
      if (!EngineRuntime.isOnline()) stopSelf(startId)
      return START_NOT_STICKY
    }

    if (intent.action == ACTION_STOP) {
      EngineRuntime.requestStop(applicationContext, reason = "notification_stop")
      stopSelf(startId)
      return START_NOT_STICKY
    }

    if (!PermissionChecks.hasRecordAudio(this)) {
      EngineRuntime.onServiceStartFailed(
        context = applicationContext,
        reason = EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED,
        message = "RECORD_AUDIO permission missing when starting EngineService"
      )
      stopSelf(startId)
      return START_NOT_STICKY
    }

    val title = intent.getStringExtra(EXTRA_NOTIFICATION_TITLE)
    val text = intent.getStringExtra(EXTRA_NOTIFICATION_TEXT)
    val notification = NotificationHelper.buildNotification(this, title, text)

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NotificationHelper.NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )
      } else {
        startForeground(NotificationHelper.NOTIFICATION_ID, notification)
      }
    } catch (t: Throwable) {
      val reason = EngineRuntime.mapStartException(t)
      EngineRuntime.onServiceStartFailed(
        context = applicationContext,
        reason = reason,
        message = t.message ?: "startForeground failed"
      )
      stopSelf(startId)
      return START_NOT_STICKY
    }

    EngineRuntime.onServiceForegroundStarted(this)
    // Not to go online again by itself, but to say that the phone is offline.
    return START_STICKY
  }

  fun stopForegroundAndSelf() {
    runCatching {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }
    stopSelf()
  }

  /** Swiped away from the recent apps: stays online (ADR-072). */
  override fun onTaskRemoved(rootIntent: Intent?) {
    EngineRuntime.onAppSwipedAway()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    EngineRuntime.onServiceDestroyed(this)
    super.onDestroy()
  }
}
