package com.abinath.wifitalkie.wtengine.engine.android.map

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.map.MapFileInfo
import com.abinath.wifitalkie.wtengine.engine.core.map.MapFileProbe
import java.io.File

/** Map choices (ADR-046). Plain values, no secrets. */
object MapPrefs {
  private const val FILE = "wt_map"
  private const val KEY_SHARE = "shareLocation"
  private const val KEY_BASE = "baseMap"

  fun toMap(context: Context): Map<String, Any?> {
    val sp = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    return mapOf(
      "shareLocation" to sp.getBoolean(KEY_SHARE, false),
      "baseMap" to (sp.getString(KEY_BASE, "online") ?: "online")
    )
  }

  fun set(context: Context, shareLocation: Boolean?, baseMap: String?) {
    val e = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
    if (shareLocation != null) e.putBoolean(KEY_SHARE, shareLocation)
    if (baseMap != null) e.putString(KEY_BASE, baseMap)
    e.apply()
  }
}

/**
 * Imported offline map files (.mbtiles / .pmtiles) in `filesDir/wt_maps`, named
 * `<id>_<name>.<ext>`. The file is copied in, then recognised; anything else is removed.
 */
object MapFiles {
  private const val TAG = "WtMap"
  /** A whole country in vector tiles fits; a phone's storage is the real limit. */
  const val MAX_BYTES: Long = 2L * 1024 * 1024 * 1024
  private val ID_RE = Regex("^[0-9]{1,15}$")
  private val FILE_RE = Regex("^([0-9]{1,15})_(.*)\\.(mbtiles|pmtiles)$")

  private fun dir(context: Context): File = File(context.applicationContext.filesDir, "wt_maps")

  private fun fail(reason: String): Map<String, Any?> {
    Log.w(TAG, "import failed: $reason")
    return mapOf("ok" to false, "reason" to reason)
  }

  fun import(context: Context, uri: Uri): Map<String, Any?> {
    val resolver = context.contentResolver
    var display = "map"
    var declared = -1L
    runCatching {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
        if (c.moveToFirst()) {
          if (!c.isNull(0)) display = c.getString(0)
          if (!c.isNull(1)) declared = c.getLong(1)
        }
      }
    }
    if (declared > MAX_BYTES) return fail("TOO_LARGE")
    val d = dir(context)
    if (!d.isDirectory && !d.mkdirs()) return fail("NO_STORAGE")
    val id = System.currentTimeMillis().toString()
    val tmp = File(d, "$id.part")
    try {
      val input = resolver.openInputStream(uri) ?: return fail("OPEN_FAILED")
      input.use { inp ->
        tmp.outputStream().use { out ->
          val buf = ByteArray(256 * 1024)
          var total = 0L
          while (true) {
            val n = inp.read(buf)
            if (n < 0) break
            total += n
            if (total > MAX_BYTES) {
              tmp.delete()
              return fail("TOO_LARGE")
            }
            out.write(buf, 0, n)
          }
        }
      }
      val info = probe(tmp) ?: run {
        tmp.delete()
        return fail("UNSUPPORTED")
      }
      val base = cleanName(display.substringBeforeLast('.'))
      val target = File(d, "${id}_$base.${info.kind}")
      if (!tmp.renameTo(target)) {
        tmp.delete()
        return fail("NO_STORAGE")
      }
      return mapOf("ok" to true, "file" to toMap(target, info))
    } catch (t: Throwable) {
      tmp.delete()
      return fail("IMPORT_FAILED:${t.javaClass.simpleName}")
    }
  }

  private fun cleanName(name: String): String {
    val s = name.replace(Regex("[^A-Za-z0-9 ._-]"), " ").replace(Regex("\\s+"), " ").trim()
    return s.take(40).ifEmpty { "map" }
  }

  private fun probe(f: File): MapFileInfo? {
    val head = ByteArray(MapFileProbe.PMTILES_HEADER_BYTES)
    val n = f.inputStream().use { it.read(head) }
    if (n <= 0) return null
    if (MapFileProbe.isSqlite(head)) return probeMbtiles(f)
    return MapFileProbe.probePmtiles(head.copyOf(n))
  }

  private fun probeMbtiles(f: File): MapFileInfo? = runCatching {
    SQLiteDatabase.openDatabase(f.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
      val meta = HashMap<String, String>()
      db.rawQuery("SELECT name, value FROM metadata", null).use { c ->
        while (c.moveToNext()) {
          if (!c.isNull(0) && !c.isNull(1)) meta[c.getString(0).lowercase()] = c.getString(1)
        }
      }
      db.rawQuery("SELECT 1 FROM tiles LIMIT 1", null).use { c -> if (!c.moveToFirst()) return null }
      MapFileProbe.fromMbtilesMetadata(meta)
    }
  }.getOrNull()

  private fun toMap(f: File, info: MapFileInfo): Map<String, Any?> {
    val m = FILE_RE.matchEntire(f.name)!!
    return mapOf(
      "id" to m.groupValues[1],
      "name" to m.groupValues[2],
      "kind" to info.kind,
      "format" to info.format,
      "path" to f.absolutePath,
      "minZoom" to info.minZoom,
      "maxZoom" to info.maxZoom,
      "bounds" to info.bounds?.toList(),
      "bytes" to f.length().toDouble()
    )
  }

  /** Newest first. Files that no longer probe are skipped (not deleted). */
  fun list(context: Context): List<Map<String, Any?>> {
    val files = dir(context).listFiles() ?: return emptyList()
    return files.filter { it.isFile && FILE_RE.matches(it.name) }
      .sortedByDescending { it.name }
      .mapNotNull { f -> probe(f)?.let { toMap(f, it) } }
  }

  fun delete(context: Context, id: String): Boolean {
    if (!ID_RE.matches(id)) return false
    val files = dir(context).listFiles() ?: return false
    return files.filter { FILE_RE.matchEntire(it.name)?.groupValues?.get(1) == id }.count { it.delete() } > 0
  }
}
