package com.abinath.wifitalkie.wtengine.engine.android.safety

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.abinath.wifitalkie.wtengine.engine.android.OfflineNotice
import com.abinath.wifitalkie.wtengine.engine.core.safety.Reminder
import com.abinath.wifitalkie.wtengine.engine.core.safety.Reminders

/**
 * Shows planned notifications on time (ADR-063). JavaScript timers stop in the background, so the
 * times are kept here, twice: a timer in this process, which is exact while the engine is online,
 * and system alarms, which still come after the app was closed. An exact alarm needs a permission
 * that a messenger does not get, so there are two others: one at most 10 minutes late, which waits
 * while the phone sleeps deeply (Doze), and one that comes in Doze but up to an hour late.
 */
object ReminderScheduler {
  private const val CHANNEL_ID = "wt_reminders"
  private const val FILE = "wt_reminders"
  private const val KEY = "list"
  private const val KEY_SHOWN = "shown"
  /** One number, a tag per reminder. */
  private const val NOTIFICATION_ID = 3300
  /** The shortest window Android 12 and newer accept. */
  private const val WINDOW_MS = 10 * 60_000L

  private val timer = Handler(Looper.getMainLooper())
  /** JS has sent a list in this process. False after a restart or when only an alarm woke it. */
  private var appRuns = false

  @Synchronized
  fun set(context: Context, wanted: List<Reminder>) {
    val app = context.applicationContext
    appRuns = true
    val stored = load(app)
    val before = (prefs(app).getString(KEY_SHOWN, null) ?: "").split('\n').filter { it.isNotEmpty() }
    val shown = Reminders.shown(before, stored)
    val list = Reminders.merge(stored, wanted, shown)
    val kept = list.map { it.id }.toSet()
    val nm = NotificationManagerCompat.from(app)
    for (r in stored) if (r.id !in kept) nm.cancel(r.id, NOTIFICATION_ID)
    prefs(app).edit().putString(KEY_SHOWN, shown.joinToString("\n")).apply()
    save(app, list)
    fire(app)
  }

  /** Shows what is due and plans the next one. */
  @Synchronized
  fun fire(context: Context) {
    val app = context.applicationContext
    var list = load(app)
    val shown = Reminders.due(list, System.currentTimeMillis(), appRuns)
      .filter { show(app, it) }.map { it.id }
    if (shown.isNotEmpty()) {
      list = list.map { if (it.id in shown) it.copy(fired = true) else it }
      save(app, list)
    }
    plan(app, list)
  }

  private fun plan(app: Context, list: List<Reminder>) {
    val now = System.currentTimeMillis()
    // One that could not be shown (notifications off) waits for the next change.
    val at = Reminders.nextAtMs(list.filter { it.atMs > now })
    timer.removeCallbacksAndMessages(null)
    val alarms = app.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
    val soon = alarmIntent(app, 0)
    val inDoze = alarmIntent(app, 1)
    alarms?.cancel(soon)
    alarms?.cancel(inDoze)
    if (at == null) return
    timer.postDelayed({ fire(app) }, at - now)
    alarms?.setWindow(AlarmManager.RTC_WAKEUP, at, WINDOW_MS, soon)
    alarms?.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, inDoze)
  }

  private fun alarmIntent(app: Context, requestCode: Int): PendingIntent =
    PendingIntent.getBroadcast(
      app, requestCode, Intent(app, ReminderReceiver::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

  private fun load(app: Context): List<Reminder> =
    Reminders.decode(prefs(app).getString(KEY, null) ?: "")

  private fun save(app: Context, list: List<Reminder>) {
    prefs(app).edit().putString(KEY, Reminders.encode(list)).apply()
  }

  private fun prefs(app: Context) = app.getSharedPreferences(FILE, Context.MODE_PRIVATE)

  private fun show(app: Context, r: Reminder): Boolean {
    val nm = NotificationManagerCompat.from(app)
    if (!nm.areNotificationsEnabled()) return false
    ensureChannel(app)
    val icon = app.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_popup_reminder
    val open = app.packageManager.getLaunchIntentForPackage(app.packageName)
      ?.apply { addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP) }
      ?.let {
        PendingIntent.getActivity(
          app, 4, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
      }
    // Names and places stay off the lock screen, like chat.
    val public = NotificationCompat.Builder(app, CHANNEL_ID)
      .setSmallIcon(icon)
      .setContentTitle("WifiTalkie")
      .setContentText("Reminder about you or your team")
      .build()
    val n = NotificationCompat.Builder(app, CHANNEL_ID)
      .setSmallIcon(icon)
      .setContentTitle(r.title)
      .setContentText(r.text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(r.text))
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .setContentIntent(open)
      .setAutoCancel(true)
      .build()
    return try {
      nm.notify(r.id, NOTIFICATION_ID, n)
      true
    } catch (_: SecurityException) {
      false
    }
  }

  private fun ensureChannel(app: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    // Also when it exists: that updates the texts and leaves the user's choices alone.
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Check-in, due back and late", NotificationManager.IMPORTANCE_HIGH)
        .apply {
          description = "When you or a teammate should check in or be back"
          lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        }
    )
  }
}

class ReminderReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    ReminderScheduler.fire(context)
    OfflineNotice.check(context)
  }
}
