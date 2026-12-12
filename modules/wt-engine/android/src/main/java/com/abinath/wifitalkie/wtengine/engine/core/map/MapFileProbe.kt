package com.abinath.wifitalkie.wtengine.engine.core.map

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** What an imported offline map file holds (ADR-046). */
data class MapFileInfo(
  val kind: String, // "mbtiles" | "pmtiles"
  val format: String, // "pbf" | "png" | "jpg" | "webp"
  val minZoom: Int,
  val maxZoom: Int,
  /** west, south, east, north; null when unknown. */
  val bounds: DoubleArray?
)

/** Recognises offline map files from their first bytes / metadata. Pure. */
object MapFileProbe {
  const val PMTILES_HEADER_BYTES = 127
  private val PMTILES_MAGIC = "PMTiles".toByteArray(Charsets.US_ASCII)
  private val SQLITE_MAGIC = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)

  fun isSqlite(head: ByteArray): Boolean =
    head.size >= SQLITE_MAGIC.size && head.copyOfRange(0, SQLITE_MAGIC.size).contentEquals(SQLITE_MAGIC)

  /** PMTiles v3 header, or null when it is not one we can show. */
  fun probePmtiles(head: ByteArray): MapFileInfo? {
    if (head.size < PMTILES_HEADER_BYTES) return null
    if (!head.copyOfRange(0, 7).contentEquals(PMTILES_MAGIC) || head[7].toInt() != 3) return null
    val format = when (head[99].toInt()) {
      1 -> "pbf"
      2 -> "png"
      3 -> "jpg"
      4 -> "webp"
      else -> return null
    }
    val b = ByteBuffer.wrap(head).order(ByteOrder.LITTLE_ENDIAN)
    val minZoom = head[100].toInt() and 0xFF
    val maxZoom = head[101].toInt() and 0xFF
    if (minZoom > maxZoom || maxZoom > 30) return null
    val bounds = doubleArrayOf(
      b.getInt(102) / 1e7,
      b.getInt(106) / 1e7,
      b.getInt(110) / 1e7,
      b.getInt(114) / 1e7
    )
    return MapFileInfo("pmtiles", format, minZoom, maxZoom, if (validBounds(bounds)) bounds else null)
  }

  /** MBTiles metadata table (name -> value), or null when unusable. */
  fun fromMbtilesMetadata(meta: Map<String, String>): MapFileInfo? {
    val format = when (meta["format"]?.lowercase()) {
      "pbf", "mvt" -> "pbf"
      "png" -> "png"
      "jpg", "jpeg" -> "jpg"
      "webp" -> "webp"
      null -> "png" // MBTiles 1.0 files without a format are raster PNG
      else -> return null
    }
    val minZoom = meta["minzoom"]?.trim()?.toIntOrNull() ?: 0
    val maxZoom = meta["maxzoom"]?.trim()?.toIntOrNull() ?: 14
    if (minZoom < 0 || minZoom > maxZoom || maxZoom > 30) return null
    val bounds = meta["bounds"]?.split(',')?.mapNotNull { it.trim().toDoubleOrNull() }
      ?.takeIf { it.size == 4 }?.toDoubleArray()
    return MapFileInfo("mbtiles", format, minZoom, maxZoom, bounds?.takeIf { validBounds(it) })
  }

  private fun validBounds(b: DoubleArray): Boolean =
    b.size == 4 && b[0] in -180.0..180.0 && b[2] in -180.0..180.0 &&
      b[1] in -90.0..90.0 && b[3] in -90.0..90.0 && b[1] < b[3]
}
