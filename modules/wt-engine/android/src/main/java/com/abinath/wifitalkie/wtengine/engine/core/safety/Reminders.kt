package com.abinath.wifitalkie.wtengine.engine.core.safety

/** A notification planned for a time (ADR-063): someone wants to be back, or is late. */
data class Reminder(
  val id: String,
  val atMs: Long,
  val title: String,
  val text: String,
  val fired: Boolean = false
)

/** The planned notifications and their stored form. JS always sends the whole list. */
object Reminders {
  const val MAX = 32
  /** Ids of reminders about a teammate who did not check in (TEAM_REMINDER_PREFIX in JS). */
  private const val TEAM_PREFIX = "team:"
  private const val FIELD = '\u001F'
  private const val RECORD = '\u001E'

  /** How many ids of shown reminders are remembered. */
  const val SHOWN_MAX = 100

  /** Remembered after they left the list: teammates come back into it when this phone is online again. */
  fun shown(before: List<String>, stored: List<Reminder>): List<String> =
    (before + stored.filter { it.fired }.map { it.id }).distinct().takeLast(SHOWN_MAX)

  /** The new list. A reminder that was shown already is not shown again. */
  fun merge(
    stored: List<Reminder>,
    wanted: List<Reminder>,
    before: List<String> = emptyList()
  ): List<Reminder> {
    val shown = shown(before, stored).toSet()
    return wanted.distinctBy { it.id }.take(MAX).map { it.copy(fired = it.id in shown) }
  }

  /**
   * What to show now. Without a running app nobody heard the team, so nobody may be called late:
   * those wait until JS has read the log and sends a new list.
   */
  fun due(list: List<Reminder>, nowMs: Long, appRuns: Boolean = true): List<Reminder> =
    list.filter { !it.fired && it.atMs <= nowMs && (appRuns || !it.id.startsWith(TEAM_PREFIX)) }

  fun nextAtMs(list: List<Reminder>): Long? = list.filter { !it.fired }.minOfOrNull { it.atMs }

  fun encode(list: List<Reminder>): String = list.joinToString(RECORD.toString()) { r ->
    listOf(r.id, r.atMs.toString(), clean(r.title), clean(r.text), if (r.fired) "1" else "0")
      .joinToString(FIELD.toString())
  }

  /** Skips broken records. */
  fun decode(stored: String): List<Reminder> = stored.split(RECORD).mapNotNull { rec ->
    val f = rec.split(FIELD)
    val at = f.getOrNull(1)?.toLongOrNull()
    if (f.size != 5 || at == null) null else Reminder(f[0], at, f[2], f[3], f[4] == "1")
  }

  private fun clean(s: String): String =
    s.map { if (it == FIELD || it == RECORD) ' ' else it }.joinToString("")
}
