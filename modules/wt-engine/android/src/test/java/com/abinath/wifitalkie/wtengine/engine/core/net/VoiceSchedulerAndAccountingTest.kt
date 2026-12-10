package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.android.ResourceSnapshotReader
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceSchedulerAndAccountingTest {
  @Test
  fun absoluteScheduler3000FramesExactDeadlinesNoDelays() {
    val startMs = 10_000L
    val sched = AbsoluteVoiceScheduler(startMs = startMs, periodMs = 20L, maxLatePeriods = 2)
    val tx = VoiceTxStatsTracker()
    var now = startMs
    for (n in 0 until 3_000) {
      val step = sched.onTick(now)
      assertEquals(n.toLong(), step.frameIndex)
      assertEquals(startMs + n * 20L, step.dueMs)
      assertEquals(0L, step.skippedLate)
      assertEquals(startMs + (n + 1) * 20L, step.nextDueMs)
      assertEquals(20L, step.nextDelayMs)
      tx.recordSend(now, step.skippedLate)
      now = step.nextDueMs
    }
    val snap = tx.snapshot()
    assertEquals(3_000L, snap.framesSent)
    assertEquals(0L, snap.lateCount)
    assertEquals(20.0, snap.intervalMeanMs, 0.001)
    assertEquals(20.0, snap.intervalP95Ms, 0.001)
    assertEquals(20.0, snap.intervalMaxMs, 0.001)
  }

  @Test
  fun absoluteSchedulerConstant5msHandlerOverheadHasZeroDriftAccumulation() {
    val startMs = 5_000L
    val sched = AbsoluteVoiceScheduler(startMs = startMs, periodMs = 20L, maxLatePeriods = 2)
    val tx = VoiceTxStatsTracker()
    var now = startMs + 5L // handler wakes 5 ms late on every frame
    for (n in 0 until 3_000) {
      val step = sched.onTick(now)
      assertEquals(n.toLong(), step.frameIndex)
      assertEquals(startMs + n * 20L, step.dueMs)
      assertEquals(0L, step.skippedLate)
      assertEquals(15L, step.nextDelayMs)
      tx.recordSend(now, step.skippedLate)
      // Simulate Handler waking after nextDelayMs + 5 ms overhead
      now = step.nextDueMs + 5L
    }
    val snap = tx.snapshot()
    assertEquals(3_000L, snap.framesSent)
    assertEquals(0L, snap.lateCount)
    assertEquals(20.0, snap.intervalMeanMs, 0.001)
    assertEquals(20.0, snap.intervalMaxMs, 0.001)
  }

  @Test
  fun absoluteScheduler100msStallSkipsMissedFramesWithoutBursting() {
    val startMs = 1_000L
    val sched = AbsoluteVoiceScheduler(startMs = startMs, periodMs = 20L, maxLatePeriods = 2)
    val tx = VoiceTxStatsTracker()

    var now = startMs
    for (n in 0 until 10) {
      val step = sched.onTick(now)
      assertEquals(0L, step.skippedLate)
      tx.recordSend(now, step.skippedLate)
      now = step.nextDueMs
    }
    // Frame 10 was due at start + 200; stall 100 ms until start + 300
    now = startMs + 300L
    val afterStall = sched.onTick(now)
    assertEquals(5L, afterStall.skippedLate)
    assertEquals(15L, afterStall.frameIndex)
    assertEquals(startMs + 300L, afterStall.dueMs)
    assertEquals(startMs + 320L, afterStall.nextDueMs)
    assertEquals(20L, afterStall.nextDelayMs)
    tx.recordSend(now, afterStall.skippedLate)

    val snap = tx.snapshot()
    assertEquals(11L, snap.framesSent)
    assertEquals(5L, snap.lateCount)
    assertEquals(5L, sched.totalSkippedLate)
    assertEquals(120.0, snap.intervalMaxMs, 0.001)
  }

  @Test
  fun receiverVoiceAccountingExplainsForwardedAfterStopAndNotHolderDrops() {
    val roomKey = ByteArray(32) { (it + 1).toByte() }
    val teamId = ByteArray(32) { 0x42 }
    val localPeerId = ByteArray(32) { 0x11 }
    val localShortId = localPeerId.copyOfRange(0, 8)
    val remoteShortId = ByteArray(8) { 0x22 }
    val otherShortId = ByteArray(8) { 0x33 }

    var nowMs = 10_000L
    val core = EngineCore(
      udpOut = UdpOut { _, _, _ -> UdpSendResult.Ok },
      clock = EngineClock { nowMs },
      random = EngineRandom { n -> ByteArray(n) { 7 } },
      sink = EngineSink { }
    )
    core.setLocalIdentity(localPeerId, localShortId, FloorPriority.NORMAL, teamId)
    core.setRoomKey(1L, 1, roomKey)

    fun sealFloor(sender: ByteArray, action: Int, floorSeq: Int, seq: Long): ByteArray =
      PacketCrypto.sealPacket(
        FloorPacket(
          header = CommonHeader(PacketFlags.SECURE, sender, 1L, 1, 99L),
          action = action,
          priority = FloorPriority.NORMAL,
          floorSeq = floorSeq,
          seq = seq
        ),
        roomKey
      )

    fun sealVoice(sender: ByteArray, seq: Long): ByteArray =
      PacketCrypto.sealPacket(
        VoicePacket(
          header = CommonHeader(PacketFlags.SECURE, sender, 1L, 1, 99L),
          seq = seq,
          timestamp = seq * 320L,
          codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
          payload = ByteArray(60) { 0x55 }
        ),
        roomKey
      )

    // Remote starts floor and sends 3 voice frames -> all 3 forwarded
    core.onDatagram("10.0.0.2", 50005, sealFloor(remoteShortId, FloorAction.START, 1, 1L), nowMs)
    for (s in 1L..3L) {
      nowMs += 20L
      core.onDatagram("10.0.0.2", 50005, sealVoice(remoteShortId, s), nowMs)
    }
    // Another sender sends a voice frame while remote holds floor -> dropped as not_holder_yet
    nowMs += 5L
    core.onDatagram("10.0.0.3", 50005, sealVoice(otherShortId, 1L), nowMs)

    // Remote sends STOP, then 2 trailing voice frames arrive -> dropped as after_stop
    nowMs += 15L
    core.onDatagram("10.0.0.2", 50005, sealFloor(remoteShortId, FloorAction.STOP, 1, 2L), nowMs)
    nowMs += 20L
    core.onDatagram("10.0.0.2", 50005, sealVoice(remoteShortId, 4L), nowMs)
    nowMs += 20L
    core.onDatagram("10.0.0.2", 50005, sealVoice(remoteShortId, 5L), nowMs)

    val acct = core.getVoiceRxAccountingSnapshot()
    assertEquals(6L, acct.framesReceived)
    assertEquals(3L, acct.framesForwarded)
    assertEquals(1L, acct.dropsByReason[EngineCore.VOICE_DROP_NOT_HOLDER_YET])
    assertEquals(2L, acct.dropsByReason[EngineCore.VOICE_DROP_AFTER_STOP])
    assertEquals(
      acct.framesReceived,
      acct.framesForwarded + acct.dropsByReason.values.sum()
    )
  }

  @Test
  fun resourceSnapshotClassifierGroupsFdsAndThreadsDeterministically() {
    assertEquals("socket", ResourceSnapshotReader.classifyFdTarget("socket:[123456]"))
    assertEquals("pipe", ResourceSnapshotReader.classifyFdTarget("pipe:[98765]"))
    assertEquals("anon_inode:[eventpoll]", ResourceSnapshotReader.classifyFdTarget("anon_inode:[eventpoll]"))
    assertEquals("file:/data", ResourceSnapshotReader.classifyFdTarget("/data/user/0/com.abinath.wifitalkie/files/db"))
    assertEquals("file:/dev", ResourceSnapshotReader.classifyFdTarget("/dev/binder"))
    assertEquals("other", ResourceSnapshotReader.classifyFdTarget("weird-target"))

    assertEquals("Binder", ResourceSnapshotReader.classifyThreadComm("Binder:2368_4"))
    assertEquals("wt-engine", ResourceSnapshotReader.classifyThreadComm("wt-engine"))
    assertEquals("mqt_*", ResourceSnapshotReader.classifyThreadComm("mqt_v_js"))
    assertEquals("pool-*", ResourceSnapshotReader.classifyThreadComm("pool-3-thread-1"))
    assertEquals("RenderThread", ResourceSnapshotReader.classifyThreadComm("RenderThread"))
    assertTrue(ResourceSnapshotReader.classifyThreadComm("Worker-12") == "Worker")
  }
}
