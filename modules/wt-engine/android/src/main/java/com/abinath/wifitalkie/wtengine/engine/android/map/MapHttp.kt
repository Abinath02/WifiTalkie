package com.abinath.wifitalkie.wtengine.engine.android.map

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import org.maplibre.android.MapLibre
import org.maplibre.android.module.http.HttpRequestUtil

/**
 * MapLibre's HTTP client (ADR-046). OpenFreeMap allows at most 4 parallel requests for offline
 * downloads, so every map request goes through one client with 4 requests per host. MapLibre
 * still sets its own User-Agent, which names this app's package and version.
 *
 * MapLibre must be initialised first: touching its HTTP classes before `MapLibre.getInstance`
 * fails their static init for good, and the first tile request then aborts the process.
 *
 * Do not use the JS TransformRequestManager: it replaces this client with one that allows 20.
 */
object MapHttp {
  const val MAX_REQUESTS_PER_HOST = 4
  @Volatile private var installed = false

  fun install(context: Context) {
    if (installed) return
    val app = context.applicationContext
    Handler(Looper.getMainLooper()).post {
      if (installed) return@post
      runCatching {
        MapLibre.getInstance(app)
        val dispatcher = Dispatcher().apply {
          maxRequestsPerHost = MAX_REQUESTS_PER_HOST
          maxRequests = MAX_REQUESTS_PER_HOST * 2
        }
        HttpRequestUtil.setOkHttpClient(OkHttpClient.Builder().dispatcher(dispatcher).build())
        installed = true
        Log.i("WtMap", "http client set: $MAX_REQUESTS_PER_HOST per host")
      }.onFailure { e -> Log.w("WtMap", "http client not set: ${e.javaClass.simpleName}") }
    }
  }
}
