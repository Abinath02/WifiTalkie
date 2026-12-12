package com.abinath.wifitalkie.wtengine.engine.core.blackbox

import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BlackboxStoreTest {
  private val sid = byteArrayOf(0xac.toByte(), 0x69, 0x7d, 0x9a.toByte(), 1, 2, 3, 4)

  private fun dir(): File = Files.createTempDirectory("bb").toFile()

  private fun pkt(i: Int, n: Int = 60) = ByteArray(n) { (i * 7 + it).toByte() }

  @Test
  fun recordsListsAndReadsBurstsInSeqOrder() {
    val d = dir()
    val s = BlackboxStore(d)
    assertTrue(s.begin(BurstDirection.RX, 7L, sid, 1_000L))
    // Arrival order differs from seq order; one duplicate.
    for ((k, seq) in listOf(10L, 12L, 11L, 12L, 13L).withIndex()) {
      assertTrue(s.packet(BurstDirection.RX, 7L, seq, 1_000L + k * 20L, pkt(seq.toInt())))
    }
    assertTrue(s.list().isEmpty()) // still open
    s.end(BurstDirection.RX, 7L, 1_200L)

    val info = s.list().single()
    assertEquals(BurstDirection.RX, info.direction)
    assertEquals(7L, info.roomId)
    assertEquals("ac697d9a01020304", info.talkerShortIdHex)
    assertEquals(1_000L, info.startWallMs)
    assertEquals(200L, info.durationMs)
    assertEquals(5, info.packets)

    val packets = s.read(info.id)!!
    assertEquals(listOf(10L, 11L, 12L, 13L), packets.map { it.seq })
    assertArrayEquals(pkt(11), packets[1].payload)
  }

  @Test
  fun emptyBurstLeavesNoFileAndNewBeginEndsTheOld() {
    val d = dir()
    val s = BlackboxStore(d)
    s.begin(BurstDirection.TX, 1L, sid, 100L)
    s.end(BurstDirection.TX, 1L, 200L)
    assertEquals(0, d.listFiles()!!.size)

    s.begin(BurstDirection.RX, 1L, sid, 300L)
    s.packet(BurstDirection.RX, 1L, 0L, 300L, pkt(0))
    s.begin(BurstDirection.RX, 1L, sid, 400L) // another talker took the floor
    s.packet(BurstDirection.RX, 1L, 0L, 400L, pkt(1))
    s.endAll(500L)
    assertEquals(2, s.list().size)
    assertFalse(s.isOpen(BurstDirection.RX, 1L))
  }

  @Test
  fun burstCutShortIsStillListed() {
    val d = dir()
    val s = BlackboxStore(d)
    s.begin(BurstDirection.TX, 2L, sid, 5_000L)
    for (i in 0 until 3) s.packet(BurstDirection.TX, 2L, i.toLong(), 5_000L + i * 20L, pkt(i))
    s.end(BurstDirection.TX, 2L, 5_100L)
    // Simulate a crash before the length was written.
    val f = d.listFiles()!!.single()
    RandomAccessFile(f, "rw").use { it.seek(32); it.writeInt(0); it.writeInt(0) }
    val info = BlackboxStore(d).list().single()
    assertEquals(3, info.packets)
    assertEquals(60L, info.durationMs)
  }

  @Test
  fun retentionDropsOldestBySizeAndAge() {
    val d = dir()
    val s = BlackboxStore(d, maxTotalBytes = 2_500L, maxAgeMs = 10_000L)
    fun burst(start: Long) {
      s.begin(BurstDirection.RX, 1L, sid, start)
      for (i in 0 until 10) s.packet(BurstDirection.RX, 1L, i.toLong(), start + i * 20L, pkt(i, 100))
      s.end(BurstDirection.RX, 1L, start + 200L)
    }
    burst(1_000L) // ~1.1 KB each
    burst(2_000L)
    burst(3_000L)
    assertEquals(listOf(3_000L, 2_000L), s.list().map { it.startWallMs })
    burst(20_000L) // the others are now older than 10 s
    assertEquals(listOf(20_000L), s.list().map { it.startWallMs })
  }

  @Test
  fun rejectsBadIdsSizesAndForeignFiles() {
    val d = dir()
    val s = BlackboxStore(d, maxBurstPackets = 2)
    assertFalse(s.begin(BurstDirection.TX, 1L, byteArrayOf(1, 2), 0L))
    s.begin(BurstDirection.TX, 1L, sid, 0L)
    assertFalse(s.packet(BurstDirection.TX, 1L, 0L, 0L, ByteArray(0)))
    assertFalse(s.packet(BurstDirection.TX, 1L, 0L, 0L, ByteArray(BlackboxStore.MAX_PACKET_BYTES + 1)))
    assertTrue(s.packet(BurstDirection.TX, 1L, 0L, 0L, pkt(0)))
    assertTrue(s.packet(BurstDirection.TX, 1L, 1L, 20L, pkt(1)))
    assertFalse(s.packet(BurstDirection.TX, 1L, 2L, 40L, pkt(2))) // burst full
    s.end(BurstDirection.TX, 1L, 60L)
    File(d, "notes.txt").writeText("x")
    File(d, "123_1_1.wtbb").writeText("not a burst")
    assertEquals(1, s.list().size)
    assertNull(s.read("../etc"))
    assertNull(s.read("123_1_1"))
    assertFalse(s.delete("../x"))
    assertEquals(2, s.deleteAll())
    assertTrue(File(d, "notes.txt").exists())
  }
}
