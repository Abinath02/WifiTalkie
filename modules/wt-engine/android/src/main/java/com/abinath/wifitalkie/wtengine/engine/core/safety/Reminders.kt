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
  private const val FIELD = '\u001F'
  private const val RECORD = '\u001E'

  /** The new list. A reminder that was shown already is not shown again. */
  fun merge(stored: List<Reminder>, wanted: List<Reminder>): List<Reminder> {
    val shown = stored.filter { it.fired }.map { it.id }.toSet()
    return wanted.distinctBy { it.id }.take(MAX).map { it.copy(fired = it.id in shown) }
  }

  fun due(list: List<Reminder>, nowMs: Long): List<Reminder> =
    list.filter { !it.fired && it.atMs <= nowMs }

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
