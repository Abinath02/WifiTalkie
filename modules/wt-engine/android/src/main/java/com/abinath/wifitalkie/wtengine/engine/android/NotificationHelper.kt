package com.abinath.wifitalkie.wtengine.engine.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

object NotificationHelper {
  const val CHANNEL_ID = "wt_engine"
  const val NOTIFICATION_ID = 1001
  const val DEFAULT_TITLE = "WifiTalkie is online"
  const val DEFAULT_TEXT = "Talk, SOS and alarms reach you, also when the app is closed."

  const val HANDS_FREE_PAUSED_TEXT =
    "Talk, SOS and alarms reach you. Hands-free talk is paused until you open the app."

  /** Chat message alerts while the app is in the background (ADR-041). */
  const val MESSAGES_CHANNEL_ID = "wt_messages"
  private const val MESSAGE_ID_BASE = 2000
  private const val MESSAGE_ID_SPAN = 1000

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

  private fun ensureMessagesChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    if (manager.getNotificationChannel(MESSAGES_CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      MESSAGES_CHANNEL_ID,
      "Team messages",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "New chat messages while WifiTalkie is in the background"
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }
    manager.createNotificationChannel(channel)
  }

  /**
   * Posts (or replaces) the message alert for one channel. Returns false when notifications are
   * off or not permitted. The lock screen shows only "New message" (VISIBILITY_PRIVATE).
   */
  fun postMessage(context: Context, key: Int, title: String, text: String): Boolean {
    val nm = NotificationManagerCompat.from(context)
    if (!nm.areNotificationsEnabled()) return false
    ensureMessagesChannel(context)
    val pendingFlags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?.apply { addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP) }
    val smallIcon = context.applicationInfo.icon.takeIf { it != 0 }
      ?: android.R.drawable.ic_dialog_email
    val publicVersion = NotificationCompat.Builder(context, MESSAGES_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle("WifiTalkie")
      .setContentText("New message")
      .build()
    val builder = NotificationCompat.Builder(context, MESSAGES_CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(publicVersion)
      .setAutoCancel(true)
    if (launchIntent != null) {
      builder.setContentIntent(PendingIntent.getActivity(context, 2, launchIntent, pendingFlags))
    }
    return try {
      nm.notify(MESSAGE_ID_BASE + Math.floorMod(key, MESSAGE_ID_SPAN), builder.build())
      true
    } catch (_: SecurityException) {
      false
    }
  }

  /** Clears every message alert (the app came to the foreground). */
  fun cancelMessages(context: Context) {
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    val ids = manager.activeNotifications.map { it.id }
    for (id in ids) {
      if (id in MESSAGE_ID_BASE until MESSAGE_ID_BASE + MESSAGE_ID_SPAN) manager.cancel(id)
    }
  }

  /** Another text on the notification of the running engine. */
  fun updateText(context: Context, text: String) {
    runCatching {
      NotificationManagerCompat.from(context)
        .notify(NOTIFICATION_ID, buildNotification(context, text = text))
    }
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
      .setStyle(NotificationCompat.BigTextStyle().bigText(resolvedText))
      .setSmallIcon(smallIcon)
      .setOnlyAlertOnce(true)
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .addAction(0, "Go offline", stopPendingIntent)

    if (contentPendingIntent != null) {
      builder.setContentIntent(contentPendingIntent)
    }

    return builder.build()
  }
}
