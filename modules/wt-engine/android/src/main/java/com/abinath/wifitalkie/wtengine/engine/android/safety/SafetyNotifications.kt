package com.abinath.wifitalkie.wtengine.engine.android.safety

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.abinath.wifitalkie.wtengine.engine.android.EngineService

/**
 * Safety notifications (ADR-042) on a loud channel (alarm sound, vibration):
 * the man-down countdown with an "I'm OK" action, and SOS alarms from teammates.
 */
object SafetyNotifications {
  const val CHANNEL_ID = "wt_safety"
  private const val PREALARM_ID = 3000
  private const val SOS_ID_BASE = 3100
  private const val SOS_ID_SPAN = 100
  private const val EVACUATION_ID = 3200
  /** A phone that lies in an empty room must not sound for the whole day. */
  private const val EVACUATION_MS = 10 * 60 * 1000L
  private val VIBRATION = longArrayOf(0, 600, 300, 600, 300, 600)

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
      ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    val channel = NotificationChannel(
      CHANNEL_ID,
      "SOS and man-down alarms",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Loud alarms when a teammate sends SOS or your man-down countdown starts"
      enableVibration(true)
      vibrationPattern = VIBRATION
      setSound(
        sound,
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_ALARM)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()
      )
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    }
    manager.createNotificationChannel(channel)
  }

  private fun smallIcon(context: Context): Int =
    context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_sys_warning

  private fun openAppIntent(context: Context, requestCode: Int): PendingIntent? {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?.apply { addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP) }
      ?: return null
    return PendingIntent.getActivity(
      context,
      requestCode,
      launch,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  private fun notify(context: Context, id: Int, n: Notification): Boolean {
    val nm = NotificationManagerCompat.from(context)
    if (!nm.areNotificationsEnabled()) return false
    return try {
      nm.notify(id, n)
      true
    } catch (_: SecurityException) {
      false
    }
  }

  private fun reasonText(reason: String): String =
    if (reason == "fall") "A fall was detected." else "No movement detected."

  fun postPrealarm(context: Context, reason: String, countdownMs: Long): Boolean {
    ensureChannel(context)
    val okIntent = Intent(context, EngineService::class.java).apply {
      action = EngineService.ACTION_IM_OK
    }
    val okPending = PendingIntent.getService(
      context,
      3,
      okIntent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    val seconds = countdownMs / 1000
    val b = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle("Are you OK?")
      .setContentText("${reasonText(reason)} SOS will be sent in $seconds s.")
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setVibrate(VIBRATION)
      .setOngoing(true)
      .setUsesChronometer(true)
      .setChronometerCountDown(true)
      .setWhen(System.currentTimeMillis() + countdownMs)
      .setTimeoutAfter(countdownMs)
      .addAction(0, "I'm OK", okPending)
    openAppIntent(context, 4)?.let { b.setContentIntent(it) }
    return notify(context, PREALARM_ID, b.build())
  }

  fun postTriggered(context: Context, reason: String): Boolean {
    ensureChannel(context)
    val b = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle("SOS sent")
      .setContentText("${reasonText(reason)} Your team was alerted. Open WifiTalkie to cancel.")
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setAutoCancel(true)
    openAppIntent(context, 4)?.let { b.setContentIntent(it) }
    return notify(context, PREALARM_ID, b.build())
  }

  fun cancelPrealarm(context: Context) {
    NotificationManagerCompat.from(context).cancel(PREALARM_ID)
  }

  /** A teammate's SOS. `key` keeps one alarm per member. Text is public SOS data only. */
  fun postSos(context: Context, key: Int, title: String, text: String): Boolean {
    ensureChannel(context)
    val b = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setVibrate(VIBRATION)
      .setOnlyAlertOnce(true)
    openAppIntent(context, 5)?.let { b.setContentIntent(it) }
    return notify(context, SOS_ID_BASE + Math.floorMod(key, SOS_ID_SPAN), b.build())
  }

  /** "Everybody out" (ADR-071): the sound repeats until the person answers or opens the list. */
  fun postEvacuation(context: Context, title: String, text: String): Boolean {
    ensureChannel(context)
    val b = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setVibrate(VIBRATION)
      .setOngoing(true)
      .setTimeoutAfter(EVACUATION_MS)
    openAppIntent(context, 6)?.let { b.setContentIntent(it) }
    val n = b.build()
    n.flags = n.flags or Notification.FLAG_INSISTENT
    return notify(context, EVACUATION_ID, n)
  }

  fun cancelEvacuation(context: Context) {
    NotificationManagerCompat.from(context).cancel(EVACUATION_ID)
  }

  fun cancelSos(context: Context, key: Int) {
    NotificationManagerCompat.from(context).cancel(SOS_ID_BASE + Math.floorMod(key, SOS_ID_SPAN))
  }
}