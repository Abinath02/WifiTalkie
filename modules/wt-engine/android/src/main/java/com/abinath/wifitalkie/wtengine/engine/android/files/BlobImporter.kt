package com.abinath.wifitalkie.wtengine.engine.android.files

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import androidx.core.content.FileProvider
import com.abinath.wifitalkie.wtengine.engine.core.files.BlobStore
import java.io.ByteArrayOutputStream
import java.io.File

/** FileProvider subclass so its manifest entry cannot clash with another library's. */
class WtBlobFileProvider : FileProvider()

/**
 * Android side of file transfer (ADR-044): the app's blob store, importing a picked photo or
 * file into it, and sharing a stored file with another app.
 *
 * Photos are decoded, turned upright from their EXIF orientation, scaled to at most [maxEdge]
 * px and re-encoded as JPEG. Re-encoding drops every EXIF tag, including GPS location.
 */
object BlobImporter {
  private const val DIR = "wt_blobs"
  private const val SHARE_DIR = "wt_share"

  @Volatile private var store: BlobStore? = null

  fun store(context: Context): BlobStore =
    store ?: synchronized(this) {
      store ?: BlobStore(File(context.applicationContext.filesDir, DIR)).also { store = it }
    }

  fun importImage(context: Context, uri: Uri, maxEdge: Int, quality: Int): Map<String, Any?> {
    val resolver = context.contentResolver
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    // With inJustDecodeBounds decodeStream always returns null; only the stream can be missing.
    val boundsStream = resolver.openInputStream(uri) ?: return fail("OPEN_FAILED")
    boundsStream.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return fail("NOT_AN_IMAGE")

    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxEdge) sample *= 2
    val decoded = resolver.openInputStream(uri)?.use {
      BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
    } ?: return fail("DECODE_FAILED")

    val orientation = runCatching {
      resolver.openInputStream(uri)?.use {
        ExifInterface(it).getAttributeInt(
          ExifInterface.TAG_ORIENTATION,
          ExifInterface.ORIENTATION_NORMAL
        )
      }
    }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL

    val scale = minOf(1f, maxEdge.toFloat() / maxOf(decoded.width, decoded.height))
    val m = Matrix().apply {
      postScale(scale, scale)
      when (orientation) {
        ExifInterface.ORIENTATION_ROTATE_90 -> postRotate(90f)
        ExifInterface.ORIENTATION_ROTATE_180 -> postRotate(180f)
        ExifInterface.ORIENTATION_ROTATE_270 -> postRotate(270f)
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> postScale(-1f, 1f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> postScale(1f, -1f)
      }
    }
    val upright = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, m, true)
    if (upright !== decoded) decoded.recycle()

    val out = ByteArrayOutputStream()
    upright.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(40, 95), out)
    val width = upright.width
    val height = upright.height
    upright.recycle()

    val put = store(context).putBytes(out.toByteArray()) ?: return fail("TOO_LARGE")
    return mapOf(
      "ok" to true,
      "hash" to put.hash,
      "size" to put.size,
      "mime" to "image/jpeg",
      "width" to width,
      "height" to height
    )
  }

  fun importFile(context: Context, uri: Uri): Map<String, Any?> {
    val resolver = context.contentResolver
    var name: String? = null
    var declared = -1L
    runCatching {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
        ?.use { c ->
          if (c.moveToFirst()) {
            name = c.getString(0)
            if (!c.isNull(1)) declared = c.getLong(1)
          }
        }
    }
    if (declared > BlobStore.MAX_BYTES) return fail("TOO_LARGE")
    val put = resolver.openInputStream(uri)?.use { store(context).putStream(it) }
      ?: return fail("TOO_LARGE_OR_EMPTY")
    val mime = resolver.getType(uri) ?: "application/octet-stream"
    return mapOf(
      "ok" to true,
      "hash" to put.hash,
      "size" to put.size,
      "mime" to mime,
      "name" to (name ?: uri.lastPathSegment ?: "file")
    )
  }

  /** Opens the system share sheet for a stored file under a readable name. */
  fun share(context: Context, hash: String, mime: String, name: String): Map<String, Any?> {
    val src = store(context).completeFile(hash)?.takeIf { it.isFile } ?: return fail("MISSING")
    return shareCopy(context, mime, name) { src.copyTo(it, overwrite = true).isFile }
  }

  /**
   * Lets [write] make a file under a readable name and opens the share sheet for it. The copy of
   * the previous share is removed; this one stays until then, because the other app reads it later.
   */
  fun shareCopy(context: Context, mime: String, name: String, write: (File) -> Boolean): Map<String, Any?> {
    val dir = File(context.cacheDir, SHARE_DIR).apply { mkdirs() }
    dir.listFiles()?.forEach { it.delete() }
    val safe = name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").take(80).ifBlank { "file" }
    val copy = File(dir, safe)
    if (!write(copy)) {
      copy.delete()
      return fail("MISSING")
    }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.wtblobs", copy)
    val send = Intent(Intent.ACTION_SEND).apply {
      type = mime
      putExtra(Intent.EXTRA_STREAM, uri)
      clipData = ClipData.newRawUri(safe, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val chooser = Intent.createChooser(send, null).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    context.startActivity(chooser)
    return mapOf("ok" to true)
  }

  /** Deletes the copy made for the last share. */
  fun clearShareCopy(context: Context) {
    File(context.cacheDir, SHARE_DIR).deleteRecursively()
  }

  /** Deletes every stored file and the copy made for the last share (ADR-068). */
  fun clear(context: Context): Int {
    clearShareCopy(context)
    val store = store(context)
    return store.list().map { it.hash }.distinct().count { store.remove(it) }
  }

  private fun fail(reason: String): Map<String, Any?> {
    // Reason code only: never the file name, URI or content.
    Log.w(TAG, "import or share failed: $reason")
    return mapOf("ok" to false, "reason" to reason)
  }

  /** An import that threw: logs the exception type only (its message may hold a path). */
  fun importThrew(e: Throwable): Map<String, Any?> {
    Log.w(TAG, "import threw ${e.javaClass.simpleName}")
    return mapOf("ok" to false, "reason" to "IMPORT_FAILED")
  }

  private const val TAG = "WtFiles"
}
