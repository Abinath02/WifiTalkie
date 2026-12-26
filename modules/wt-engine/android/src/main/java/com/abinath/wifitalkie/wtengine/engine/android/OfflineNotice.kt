package com.abinath.wifitalkie.wtengine.engine.android

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.abinath.wifitalkie.wtengine.engine.android.safety.ReminderReceiver

/**
 * Says when this phone went offline without its user (ADR-072): the system ended the app, or the
 * phone restarted. No SOS and no alarm reaches it then, and nobody would notice. The microphone
 * may only be opened from the screen, so the app cannot go online again by itself.
 *
 * Android 16 did not start the service again after a crash and left "WifiTalkie is online" on the
 * screen. So the engine keeps an alarm a few minutes ahead: it only comes when nobody moves it.
 */
object OfflineNotice {
  private const val CHANNEL_ID = "wt_offline"
  private const val NOTIFICATION_ID = 3400
  private const val FILE = "wt_online"
  private const val KEY_WANTED = "wanted"
  private const val ALARM_REQUEST = 2
  private const val ALARM_AHEAD_MS = 5 * 60_000L
  const val MOVE_ALARM_MS = 2 * 60_000L

  private fun prefs(context: Context) =
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

  /** The engine is online. */
  fun online(context: Context) {
    prefs(context).edit().putBoolean(KEY_WANTED, true).apply()
    NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID)
    moveAlarm(context)
  }

  /** Called every [MOVE_ALARM_MS] while online. */
  fun moveAlarm(context: Context) {
    runCatching {
      alarms(context)?.setAndAllowWhileIdle(
        AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + ALARM_AHEAD_MS, alarm(context)
      )
    }
  }

  private fun alarms(context: Context) =
    context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager

  private fun alarm(context: Context): PendingIntent =
    PendingIntent.getBroadcast(
      context, ALARM_REQUEST, Intent(context, ReminderReceiver::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

  /** The user went offline: nothing to say. */
  fun stoppedByUser(context: Context) {
    prefs(context).edit().putBoolean(KEY_WANTED, false).apply()
    runCatching { alarms(context)?.cancel(alarm(context)) }
  }

  /** Tells it once when the phone should be online and is not. */
  fun check(context: Context) {
    if (!EngineRuntime.isStopped() || !prefs(context).getBoolean(KEY_WANTED, false)) return
    // The dead engine's service, if Android kept it, still says "online".
    runCatching { context.stopService(Intent(context, EngineService::class.java)) }
    if (post(context)) prefs(context).edit().putBoolean(KEY_WANTED, false).apply()
  }

  private fun post(context: Context): Boolean {
    val nm = NotificationManagerCompat.from(context)
    if (!nm.areNotificationsEnabled()) return false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, "Offline warnings", NotificationManager.IMPORTANCE_HIGH)
          .apply { description = "When the phone ended WifiTalkie and no alarm can reach you" }
      )
    }
    val text = "The phone ended the app or restarted. No talk, SOS or alarm reaches you. " +
      "Open WifiTalkie and tap Go online."
    val b = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(
        context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_sys_warning
      )
      .setContentTitle("WifiTalkie is offline")
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_ERROR)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
    context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?.apply { addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP) }
      ?.let {
        b.setContentIntent(
          PendingIntent.getActivity(
            context, 7, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
          )
        )
      }
    return try {
      nm.notify(NOTIFICATION_ID, b.build())
      true
    } catch (_: SecurityException) {
      false
    }
  }
}
