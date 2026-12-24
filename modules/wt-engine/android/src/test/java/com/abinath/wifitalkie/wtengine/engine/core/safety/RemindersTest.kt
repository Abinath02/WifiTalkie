package com.abinath.wifitalkie.wtengine.engine.core.safety

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemindersTest {
  private fun r(id: String, at: Long) = Reminder(id, at, "Ravi is late", "North path, பாதை")

  @Test
  fun showsEachReminderOnce() {
    var list = Reminders.merge(emptyList(), listOf(r("a", 100), r("b", 200)))
    assertEquals(100L, Reminders.nextAtMs(list))
    assertTrue(Reminders.due(list, 99).isEmpty())
    assertEquals(listOf("a"), Reminders.due(list, 100).map { it.id })
    list = list.map { if (it.id == "a") it.copy(fired = true) else it }
    // The same list again, as after every chat message.
    list = Reminders.merge(list, listOf(r("a", 100), r("b", 200)))
    assertEquals(200L, Reminders.nextAtMs(list))
    assertTrue(Reminders.due(list, 150).isEmpty())
    // Back, or more time: gone, or a new one.
    list = Reminders.merge(list, listOf(r("b2", 300)))
    assertEquals(listOf("b2"), list.map { it.id })
    assertNull(Reminders.nextAtMs(emptyList()))
  }

  @Test
  fun doesNotRepeatOneThatLeftTheListForAWhile() {
    val fired = listOf(r("team:in:bb:1", 100).copy(fired = true))
    // Offline: the list is empty. Online again: the same reminder.
    val shown = Reminders.shown(emptyList(), fired)
    val offline = Reminders.merge(fired, emptyList(), shown)
    val again = Reminders.merge(offline, listOf(r("team:in:bb:1", 100), r("team:in:bb:9", 100)), shown)
    assertEquals(listOf("team:in:bb:9"), Reminders.due(again, 200).map { it.id })
    assertEquals(Reminders.SHOWN_MAX, Reminders.shown((1..300).map { "x$it" }, fired).size)
  }

  @Test
  fun callsNobodyLateWithoutTheApp() {
    val list = listOf(r("in:aa:1", 100), r("team:in:bb:1", 100), r("trip:0000000a:1", 100))
    assertEquals(3, Reminders.due(list, 100, appRuns = true).size)
    assertEquals(
      listOf("in:aa:1", "trip:0000000a:1"),
      Reminders.due(list, 100, appRuns = false).map { it.id }
    )
  }

  @Test
  fun isBoundedAndWithoutDoubles() {
    assertEquals(Reminders.MAX, Reminders.merge(emptyList(), (1..50).map { r("x$it", 1) }).size)
    assertEquals(1, Reminders.merge(emptyList(), listOf(r("a", 1), r("a", 2))).size)
  }

  @Test
  fun survivesStorage() {
    val list = listOf(r("a", 100).copy(fired = true), r("b", 200))
    assertEquals(list, Reminders.decode(Reminders.encode(list)))
    assertEquals(emptyList<Reminder>(), Reminders.decode(""))
    val odd = Reminder("c", 5, "a\u001Fb\u001Ec", "")
    assertEquals(listOf(odd.copy(title = "a b c")), Reminders.decode(Reminders.encode(listOf(odd))))
    assertEquals(listOf("b"), Reminders.decode("junk\u001E" + Reminders.encode(listOf(r("b", 2)))).map { it.id })
  }
}
