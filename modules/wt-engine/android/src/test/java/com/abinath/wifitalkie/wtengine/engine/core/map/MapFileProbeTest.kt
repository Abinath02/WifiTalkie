package com.abinath.wifitalkie.wtengine.engine.core.map

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MapFileProbeTest {
  private fun pmtiles(type: Int, minZ: Int = 0, maxZ: Int = 14): ByteArray {
    val b = ByteBuffer.allocate(127).order(ByteOrder.LITTLE_ENDIAN)
    b.put("PMTiles".toByteArray()).put(3.toByte())
    b.position(99)
    b.put(type.toByte()).put(minZ.toByte()).put(maxZ.toByte())
    b.putInt(799_000_000).putInt(96_000_000).putInt(805_000_000).putInt(99_000_000)
    return b.array()
  }

  @Test
  fun readsPmtilesHeader() {
    val info = MapFileProbe.probePmtiles(pmtiles(1))!!
    assertEquals("pmtiles", info.kind)
    assertEquals("pbf", info.format)
    assertEquals(14, info.maxZoom)
    assertArrayEquals(doubleArrayOf(79.9, 9.6, 80.5, 9.9), info.bounds!!, 1e-9)
    assertEquals("png", MapFileProbe.probePmtiles(pmtiles(2))!!.format)
    assertNull(MapFileProbe.probePmtiles(pmtiles(5))) // avif
    assertNull(MapFileProbe.probePmtiles(pmtiles(1, minZ = 9, maxZ = 3)))
    assertNull(MapFileProbe.probePmtiles(ByteArray(127)))
    assertNull(MapFileProbe.probePmtiles(pmtiles(1).copyOf(50)))
  }

  @Test
  fun readsMbtilesMetadata() {
    val v = MapFileProbe.fromMbtilesMetadata(
      mapOf("format" to "pbf", "minzoom" to "0", "maxzoom" to "14", "bounds" to "79.9,9.6,80.5,9.9")
    )!!
    assertEquals("pbf", v.format)
    assertArrayEquals(doubleArrayOf(79.9, 9.6, 80.5, 9.9), v.bounds!!, 1e-9)
    assertEquals("png", MapFileProbe.fromMbtilesMetadata(emptyMap())!!.format)
    assertEquals("jpg", MapFileProbe.fromMbtilesMetadata(mapOf("format" to "jpeg"))!!.format)
    assertNull(MapFileProbe.fromMbtilesMetadata(mapOf("format" to "tiff")))
    assertNull(MapFileProbe.fromMbtilesMetadata(mapOf("minzoom" to "9", "maxzoom" to "2")))
    assertNull(MapFileProbe.fromMbtilesMetadata(mapOf("bounds" to "1,2,3"))!!.bounds)
  }

  @Test
  fun recognisesSqlite() {
    assertTrue(MapFileProbe.isSqlite("SQLite format 3\u0000rest".toByteArray()))
    assertFalse(MapFileProbe.isSqlite("PMTiles".toByteArray()))
  }
}
