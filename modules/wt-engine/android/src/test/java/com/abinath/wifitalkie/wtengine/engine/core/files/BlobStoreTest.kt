package com.abinath.wifitalkie.wtengine.engine.core.files

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BlobStoreTest {
  private fun store(max: Long = BlobStore.MAX_BYTES): Pair<BlobStore, File> {
    val dir = Files.createTempDirectory("blobs").toFile()
    return BlobStore(dir, max) to dir
  }

  private fun data(n: Int) = ByteArray(n) { (it * 31 + 7).toByte() }

  @Test
  fun putReadAndStat() {
    val (s, _) = store()
    val bytes = data(100_000)
    val put = s.putBytes(bytes)!!
    assertEquals(100_000L, put.size)
    assertEquals(BlobStore.sha256Hex(bytes.inputStream()), put.hash)
    assertEquals(BlobStore.Stat("complete", 100_000), s.stat(put.hash))
    assertArrayEquals(bytes.copyOfRange(49_152, 98_304), s.read(put.hash, 49_152, 49_152))
    assertArrayEquals(bytes.copyOfRange(98_304, 100_000), s.read(put.hash, 98_304, 49_152))
    assertNull(s.read(put.hash, 100_000, 10))
    // Same content again: same name, no error.
    assertEquals(put, s.putBytes(bytes))
  }

  @Test
  fun downloadAcceptedOnlyWithMatchingHash() {
    val (src, _) = store()
    val (dst, _) = store()
    val bytes = data(70_000)
    val hash = src.putBytes(bytes)!!.hash
    assertTrue(dst.begin(hash, 70_000))
    assertEquals("partial", dst.stat(hash).state)
    // Out of order chunks.
    assertTrue(dst.write(hash, 49_152, bytes.copyOfRange(49_152, 70_000)))
    assertTrue(dst.write(hash, 0, bytes.copyOfRange(0, 49_152)))
    assertFalse(dst.write(hash, 69_999, ByteArray(2)))
    assertTrue(dst.finish(hash))
    assertArrayEquals(bytes, dst.read(hash, 0, 70_000))

    val other = "ab".repeat(32)
    assertTrue(dst.begin(other, 10))
    assertTrue(dst.write(other, 0, ByteArray(10)))
    assertFalse(dst.finish(other))
    assertEquals("missing", dst.stat(other).state)
  }

  @Test
  fun rejectsBadNamesAndSizes() {
    val (s, dir) = store(max = 1000)
    assertFalse(s.begin("../../etc", 10))
    assertFalse(s.begin("AB".repeat(32), 10))
    assertFalse(s.begin("ab".repeat(32), 0))
    assertFalse(s.begin("ab".repeat(32), 1001))
    assertNull(s.read("..", 0, 1))
    assertEquals("missing", s.stat("../x").state)
    assertNull(s.putBytes(ByteArray(1001)))
    assertNull(s.putBytes(ByteArray(0)))
    // Temp files are cleaned up.
    assertTrue(dir.listFiles()!!.isEmpty())
  }

  @Test
  fun listsAndRemovesFilesAndUnfinishedDownloads() {
    val (s, dir) = store()
    val put = s.putBytes(data(500))!!
    val part = "ab".repeat(32)
    assertTrue(s.begin(part, 900))
    File(dir, "notes.txt").writeText("x")
    File(dir, put.hash).setLastModified(1_000_000)
    assertEquals(
      setOf(
        BlobStore.Item(put.hash, 500, 1_000_000, complete = true),
        BlobStore.Item(part, 900, File(dir, "$part.part").lastModified(), complete = false)
      ),
      s.list().toSet()
    )
    // Sent again: new again.
    s.putBytes(data(500))
    assertTrue(s.list().first { it.complete }.atMs > 1_000_000)

    assertTrue(s.remove(put.hash))
    assertFalse(s.remove(put.hash))
    assertTrue(s.remove(part))
    assertFalse(s.remove("notes.txt"))
    assertFalse(s.remove("../${dir.name}/notes.txt"))
    assertEquals(emptyList<BlobStore.Item>(), s.list())
    assertTrue(File(dir, "notes.txt").isFile)
    assertEquals("missing", s.stat(put.hash).state)
    // It can come back.
    assertEquals(put, s.putBytes(data(500)))
  }

  @Test
  fun dropsWhatACutOffImportLeft() {
    val (s, dir) = store()
    val put = s.putBytes(data(10))!!
    File(dir, "in-123.tmp").writeBytes(data(50))
    val again = BlobStore(dir)
    assertFalse(File(dir, "in-123.tmp").exists())
    assertEquals("complete", again.stat(put.hash).state)
  }
}
