// Between the microphone callback, which must not wait, and the capture thread.
import Foundation

/// Fixed-size sample queue for one writer and one reader. The lock is held only for a copy.
public final class SampleFifo: @unchecked Sendable {
  private let lock = NSLock()
  private var ring: [Float]
  private var head = 0
  private var count = 0
  private var dropped: Int64 = 0

  public init(capacity: Int) {
    precondition(capacity > 0)
    ring = [Float](repeating: 0, count: capacity)
  }

  /// Samples lost because the reader was too slow.
  public var droppedSamples: Int64 {
    lock.lock()
    defer { lock.unlock() }
    return dropped
  }

  /// Samples that do not fit are dropped. Allocates nothing.
  public func write(_ samples: UnsafeBufferPointer<Float>) {
    lock.lock()
    defer { lock.unlock() }
    let n = min(samples.count, ring.count - count)
    dropped += Int64(samples.count - n)
    var at = (head + count) % ring.count
    for i in 0..<n {
      ring[at] = samples[i]
      at += 1
      if at == ring.count { at = 0 }
    }
    count += n
  }

  public func readAll() -> [Float] {
    lock.lock()
    defer { lock.unlock() }
    let first = min(count, ring.count - head)
    let out = Array(ring[head..<(head + first)]) + Array(ring[0..<(count - first)])
    head = (head + count) % ring.count
    count = 0
    return out
  }
}

/// Turns what the microphone delivers (any rate, blocks of any size, -1...1) into 20 ms blocks at
/// 48 kHz in PCM16 scale. Linear interpolation is enough here: what it adds lies above the
/// decimator's cut-off, which runs next.
public final class MicFramer {
  public static let frameSamples = 960
  private let step: Double
  private var position = 0.0
  private var last: Float = 0
  private var pending: [Float] = []

  /// nil for a rate no microphone has; a route that is just changing can report 0.
  public init?(inputRateHz: Double) {
    guard inputRateHz >= 8_000, inputRateHz <= 384_000 else { return nil }
    step = inputRateHz / 48_000
  }

  public func push(_ samples: [Float]) -> [[Float]] {
    if step == 1 {
      for s in samples { pending.append(s * 32_768) }
    } else {
      // `position` counts from `last`, the final sample of the block before.
      while position < Double(samples.count) {
        let i = Int(position)
        let a = i == 0 ? last : samples[i - 1]
        pending.append((a + (samples[i] - a) * Float(position - Double(i))) * 32_768)
        position += step
      }
      position -= Double(samples.count)
      if let s = samples.last { last = s }
    }
    var out: [[Float]] = []
    var at = 0
    while pending.count - at >= Self.frameSamples {
      out.append(Array(pending[at..<(at + Self.frameSamples)]))
      at += Self.frameSamples
    }
    pending.removeFirst(at)
    return out
  }
}
