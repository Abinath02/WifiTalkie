package com.abinath.wifitalkie.wtengine.engine.android.net

/**
 * Pure single-in-flight resolution queue for Android legacy NsdManager.resolveService (API < 34),
 * enforcing at most one active resolve at a time and bounded retries with backoff on
 * NsdManager.FAILURE_ALREADY_ACTIVE.
 */
class NsdResolveQueue<T>(
  private val keyOf: (T) -> String,
  private val maxRetries: Int = DEFAULT_MAX_RETRIES,
  private val baseBackoffMs: Long = DEFAULT_BASE_BACKOFF_MS,
  private val maxQueued: Int = DEFAULT_MAX_QUEUED
) {
  companion object {
    const val DEFAULT_MAX_RETRIES: Int = 3
    const val DEFAULT_BASE_BACKOFF_MS: Long = 250L
    const val DEFAULT_MAX_QUEUED: Int = 64
  }

  data class ResolveTask<T>(
    val key: String,
    val item: T,
    val attempt: Int
  )

  sealed class FailureOutcome<out T> {
    data class RetryAfter<T>(val task: ResolveTask<T>, val delayMs: Long) : FailureOutcome<T>()
    data class Dropped(val key: String) : FailureOutcome<Nothing>()
  }

  private val pending = LinkedHashMap<String, ResolveTask<T>>()
  private var inFlight: ResolveTask<T>? = null

  fun activeKey(): String? = inFlight?.key

  /** This very attempt is still waiting for its answer. */
  fun isActive(task: ResolveTask<T>): Boolean = inFlight === task

  fun pendingSize(): Int = pending.size

  fun enqueue(item: T): ResolveTask<T>? {
    val key = keyOf(item)
    if (inFlight?.key == key || pending.containsKey(key)) {
      return null
    }
    if (inFlight == null) {
      val task = ResolveTask(key = key, item = item, attempt = 0)
      inFlight = task
      return task
    }
    if (pending.size >= maxQueued) {
      return null
    }
    pending[key] = ResolveTask(key = key, item = item, attempt = 0)
    return null
  }

  fun onResolved(key: String): ResolveTask<T>? {
    if (inFlight?.key == key) {
      inFlight = null
    }
    pending.remove(key)
    return pollNext()
  }

  fun onFailed(key: String, retryable: Boolean): Pair<FailureOutcome<T>, ResolveTask<T>?> {
    val current = if (inFlight?.key == key) {
      inFlight.also { inFlight = null }
    } else {
      pending.remove(key)
    }

    if (current != null && retryable && current.attempt < maxRetries) {
      val nextAttempt = current.attempt + 1
      val retryTask = current.copy(attempt = nextAttempt)
      val delayMs = baseBackoffMs * nextAttempt
      return FailureOutcome.RetryAfter(retryTask, delayMs) to pollNext()
    }

    return FailureOutcome.Dropped(key) to pollNext()
  }

  fun enqueueRetry(task: ResolveTask<T>): ResolveTask<T>? {
    if (inFlight?.key == task.key || pending.containsKey(task.key)) {
      return null
    }
    if (inFlight == null) {
      inFlight = task
      return task
    }
    if (pending.size < maxQueued) {
      pending[task.key] = task
    }
    return null
  }

  /** Forgets a service that is gone or never answers. Returns the task to start instead, if any. */
  fun remove(key: String): ResolveTask<T>? {
    pending.remove(key)
    if (inFlight?.key == key) {
      inFlight = null
    }
    return pollNext()
  }

  fun clear() {
    pending.clear()
    inFlight = null
  }

  private fun pollNext(): ResolveTask<T>? {
    if (inFlight != null || pending.isEmpty()) {
      return null
    }
    val iter = pending.entries.iterator()
    val next = iter.next().value
    iter.remove()
    inFlight = next
    return next
  }
}
