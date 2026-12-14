package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context
import android.util.Log

/**
 * RNNoise v0.2 (xiph, BSD-3) through `libwt_rnnoise.so` (ADR-047): a recurrent neural network
 * that removes background noise from 10 ms frames at 48 kHz and reports a voice probability.
 * The trained weights ship as an asset blob (scripts/dev/rnnoise_blob.py) and load once.
 */
object RnNoise {
  private const val LOG_TAG = "WtAudio"
  private const val ASSET = "rnnoise/rnnoise_0b50c45.bin"
  const val FRAME_SAMPLES: Int = 480

  @Volatile private var libLoaded: Boolean? = null
  @Volatile var ready: Boolean = false
    private set

  private fun loadLib(): Boolean {
    libLoaded?.let { return it }
    val ok = runCatching { System.loadLibrary("wt_rnnoise") }.isSuccess
    libLoaded = ok
    return ok
  }

  /** Loads the library and model (blocking, ~tens of ms). Safe to call repeatedly. */
  @Synchronized
  fun load(context: Context): Boolean {
    if (ready) return true
    if (!loadLib()) {
      Log.w(LOG_TAG, "rnnoise: native library missing, noise suppression off")
      return false
    }
    val blob = runCatching {
      context.applicationContext.assets.open(ASSET).use { it.readBytes() }
    }.getOrNull()
    if (blob == null) {
      Log.w(LOG_TAG, "rnnoise: model asset missing, noise suppression off")
      return false
    }
    val ok = nativeLoadModel(blob) && nativeFrameSize() == FRAME_SAMPLES
    ready = ok
    Log.i(LOG_TAG, "rnnoise: model ${if (ok) "loaded" else "rejected"} (${blob.size} bytes)")
    return ok
  }

  /** A per-capture denoiser, or null when the model is not loaded. */
  fun createDenoiser(): Denoiser? {
    if (!ready) return null
    val handle = nativeCreate()
    return if (handle == 0L) null else Denoiser(handle)
  }

  /** One RNNoise state. Use from one thread; [close] when the capture ends. */
  class Denoiser internal constructor(private var handle: Long) : AutoCloseable {
    /** Denoises 480 samples (PCM16 scale) in place; returns the voice probability 0..1. */
    fun process(frame: FloatArray): Float {
      val h = handle
      if (h == 0L) return 1f
      return nativeProcess(h, frame)
    }

    override fun close() {
      val h = handle
      handle = 0L
      if (h != 0L) nativeDestroy(h)
    }
  }

  @JvmStatic private external fun nativeLoadModel(blob: ByteArray): Boolean
  @JvmStatic private external fun nativeFrameSize(): Int
  @JvmStatic private external fun nativeCreate(): Long
  @JvmStatic private external fun nativeProcess(handle: Long, frame: FloatArray): Float
  @JvmStatic private external fun nativeDestroy(handle: Long)
}
