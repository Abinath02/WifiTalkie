package com.abinath.wifitalkie.wtengine.engine.android

import android.system.Os
import java.io.File
import java.util.TreeMap

data class ResourceSnapshot(
  val totalFds: Int,
  val fdsByType: Map<String, Int>,
  val totalThreads: Int,
  val threadsByPrefix: Map<String, Int>
)

/**
 * DEV-only own-process resource snapshot reader (`/proc/self/fd` and `/proc/self/task/∗/comm`).
 * Never reads outside `/proc/self` and never throws.
 */
object ResourceSnapshotReader {
  fun classifyFdTarget(target: String): String {
    val t = target.trim()
    return when {
      t.startsWith("socket:") -> "socket"
      t.startsWith("pipe:") -> "pipe"
      t.startsWith("anon_inode:") -> t
      t.startsWith("/dev/") -> "file:/dev"
      t.startsWith("/data/") -> "file:/data"
      t.startsWith("/system/") -> "file:/system"
      t.startsWith("/apex/") -> "file:/apex"
      t.startsWith("/vendor/") -> "file:/vendor"
      t.startsWith("/product/") -> "file:/product"
      t.startsWith("/proc/") -> "file:/proc"
      t.startsWith("/memfd:") -> "file:/memfd"
      t.startsWith("/") -> {
        val secondSlash = t.indexOf('/', 1)
        if (secondSlash > 1) "file:${t.substring(0, secondSlash)}" else "file:/"
      }
      else -> "other"
    }
  }

  fun classifyThreadComm(rawComm: String): String {
    val comm = rawComm.trim()
    if (comm.isEmpty()) return "unknown"
    return when {
      comm.startsWith("Binder:") -> "Binder"
      comm.startsWith("wt-engine") -> "wt-engine"
      comm.startsWith("wt-udp") -> "wt-udp"
      comm.startsWith("wt-tcp") -> "wt-tcp"
      comm.startsWith("wt-nsd") -> "wt-nsd"
      comm.startsWith("mqt_") -> "mqt_*"
      comm.startsWith("OkHttp") -> "OkHttp"
      comm.startsWith("Okio") -> "Okio"
      comm.startsWith("pool-") -> "pool-*"
      comm.startsWith("Jit thread") -> "Jit"
      comm.startsWith("HeapTaskDaemon") -> "HeapTaskDaemon"
      comm.startsWith("RenderThread") -> "RenderThread"
      comm.startsWith("hwuiTask") -> "hwuiTask"
      comm.startsWith("AsyncTask") -> "AsyncTask"
      comm.startsWith("Expo") || comm.startsWith("expo") -> "Expo"
      comm.startsWith("NsdManager") -> "NsdManager"
      comm.startsWith("Connectivity") -> "Connectivity"
      else -> {
        // Strip trailing "-123" / "_123" / " 123" numeric suffixes so worker pools group cleanly
        comm.replace(Regex("""[-_\s#]*\d+$"""), "").ifEmpty { comm }
      }
    }
  }

  fun capture(): ResourceSnapshot {
    val fds = TreeMap<String, Int>()
    var totalFds = 0
    runCatching {
      val fdDir = File("/proc/self/fd")
      val entries = fdDir.listFiles() ?: emptyArray()
      for (entry in entries) {
        val target = runCatching { Os.readlink(entry.absolutePath) }.getOrNull() ?: continue
        val bucket = classifyFdTarget(target)
        fds[bucket] = (fds[bucket] ?: 0) + 1
        totalFds += 1
      }
    }

    val threads = TreeMap<String, Int>()
    var totalThreads = 0
    runCatching {
      val taskDir = File("/proc/self/task")
      val entries = taskDir.listFiles() ?: emptyArray()
      for (entry in entries) {
        val commFile = File(entry, "comm")
        val comm = runCatching { commFile.readText() }.getOrNull() ?: continue
        val prefix = classifyThreadComm(comm)
        threads[prefix] = (threads[prefix] ?: 0) + 1
        totalThreads += 1
      }
    }

    return ResourceSnapshot(
      totalFds = totalFds,
      fdsByType = fds,
      totalThreads = totalThreads,
      threadsByPrefix = threads
    )
  }

  fun toMap(snap: ResourceSnapshot): Map<String, Any?> = mapOf(
    "totalFds" to snap.totalFds,
    "fdsByType" to snap.fdsByType,
    "totalThreads" to snap.totalThreads,
    "threadsByPrefix" to snap.threadsByPrefix
  )
}
