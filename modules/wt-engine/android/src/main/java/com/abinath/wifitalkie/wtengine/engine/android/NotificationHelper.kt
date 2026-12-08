package com.abinath.wifitalkie.wtengine.engine.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat

object NotificationHelper {
  const val CHANNEL_ID = "wt_engine"
  const val NOTIFICATION_ID = 1001
  const val DEFAULT_TITLE = "WifiTalkie Engine"
  const val DEFAULT_TEXT = "Background voice engine active"

  fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return
    }
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    val existing = manager.getNotificationChannel(CHANNEL_ID)
    if (existing != null) {
      return
    }
    val channel = NotificationChannel(
      CHANNEL_ID,
      "WifiTalkie Engine",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Persistent notification while the WifiTalkie native engine is running"
      setShowBadge(false)
    }
    manager.createNotificationChannel(channel)
  }

  fun buildNotification(
    context: Context,
    title: String? = null,
    text: String? = null
  ): Notification {
    ensureChannel(context)

    val resolvedTitle = title?.takeIf { it.isNotBlank() } ?: DEFAULT_TITLE
    val resolvedText = text?.takeIf { it.isNotBlank() } ?: DEFAULT_TEXT

    val pendingFlags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    val launchIntent = context.packageManager
      .getLaunchIntentForPackage(context.packageName)
      ?.apply {
        addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
    val contentPendingIntent = launchIntent?.let {
      PendingIntent.getActivity(context, 0, it, pendingFlags)
    }

    val stopIntent = Intent(context, EngineService::class.java).apply {
      action = EngineService.ACTION_STOP
    }
    val stopPendingIntent = PendingIntent.getService(context, 1, stopIntent, pendingFlags)

    val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
      ?: android.R.drawable.ic_btn_speak_now

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setContentTitle(resolvedTitle)
      .setContentText(resolvedText)
      .setSmallIcon(smallIcon)
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .addAction(0, "Stop", stopPendingIntent)

    if (contentPendingIntent != null) {
      builder.setContentIntent(contentPendingIntent)
    }

    return builder.build()
  }
}
