// Swift twin of engine/core/EngineStateMachine.kt (+ EngineState, EngineEvent, EngineErrorReason,
// LockSet). Thread-safe; listeners are called outside the state lock, in order.
import Foundation

public enum EngineState: String, Equatable, Sendable {
  case STOPPED
  case STARTING
  case RUNNING
  case STOPPING
}

public enum EngineEvent: Equatable, Sendable {
  case stateChanged(state: EngineState, reason: String?, tsMs: Int64)
  case errorOccurred(code: String, message: String, tsMs: Int64)

  public var tsMs: Int64 {
    switch self {
    case .stateChanged(_, _, let t), .errorOccurred(_, _, let t): return t
    }
  }
}

public enum EngineErrorReason: String, Equatable, Sendable {
  case PERMISSION_RECORD_AUDIO_DENIED
  case START_NOT_ALLOWED
  case SERVICE_START_FAILED

  public var code: String { rawValue }
}

/// What the engine holds while RUNNING (on iOS: the audio session / background audio mode).
public protocol LockSet: AnyObject {
  func acquire() throws
  func release() throws
}

public final class EngineStateMachine: @unchecked Sendable {
  public struct Snapshot: Equatable, Sendable {
    public var state: EngineState
    public var sinceMs: Int64
  }

  public enum BeginStartOutcome: Equatable, Sendable {
    case ENTERED_STARTING, ALREADY_STARTING, ALREADY_RUNNING, BUSY_STOPPING
  }

  public enum BeginStopOutcome: Equatable, Sendable {
    case ENTERED_STOPPING, CANCELLED_STARTING, ALREADY_STOPPED, ALREADY_STOPPING
  }

  private let lockSet: LockSet
  private let clockMs: () -> Int64
  private let guardLock = NSLock()
  private let emitLock = NSLock()
  private var state = EngineState.STOPPED
  private var sinceMs: Int64
  private var locksHeld = false
  private var pending: [EngineEvent] = []
  private var listeners: [UUID: (EngineEvent) -> Void] = [:]
  private var listenerOrder: [UUID] = []

  public init(lockSet: LockSet, clockMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.lockSet = lockSet
    self.clockMs = clockMs
    sinceMs = clockMs()
  }

  public func snapshot() -> Snapshot { locked { Snapshot(state: state, sinceMs: sinceMs) } }

  @discardableResult
  public func addListener(_ listener: @escaping (EngineEvent) -> Void) -> () -> Void {
    let id = UUID()
    locked {
      listeners[id] = listener
      listenerOrder.append(id)
    }
    return { [weak self] in
      self?.locked {
        self?.listeners.removeValue(forKey: id)
        self?.listenerOrder.removeAll { $0 == id }
      }
    }
  }

  public func emitError(code: String, message: String) {
    locked { pending.append(.errorOccurred(code: code, message: message, tsMs: clockMs())) }
    drain()
  }

  public func beginStart() -> BeginStartOutcome {
    let out: BeginStartOutcome = locked {
      switch state {
      case .STOPPED:
        enter(.STARTING, nil)
        return .ENTERED_STARTING
      case .STARTING: return .ALREADY_STARTING
      case .RUNNING: return .ALREADY_RUNNING
      case .STOPPING: return .BUSY_STOPPING
      }
    }
    drain()
    return out
  }

  @discardableResult
  public func onStarted() -> Bool {
    let ok: Bool = locked {
      guard state == .STARTING else { return false }
      do {
        if !locksHeld {
          try lockSet.acquire()
          locksHeld = true
        }
      } catch {
        releaseLocks(force: true)
        let code = EngineErrorReason.SERVICE_START_FAILED.code
        let now = clockMs()
        pending.append(.errorOccurred(code: code, message: "Failed to acquire engine locks", tsMs: now))
        enter(.STOPPED, code, now)
        return false
      }
      enter(.RUNNING, nil)
      return true
    }
    drain()
    return ok
  }

  @discardableResult
  public func failStart(_ reason: EngineErrorReason, message: String) -> Bool {
    let ok: Bool = locked {
      guard state == .STARTING else { return false }
      releaseLocks(force: false)
      let now = clockMs()
      pending.append(.errorOccurred(code: reason.code, message: message, tsMs: now))
      enter(.STOPPED, reason.code, now)
      return true
    }
    drain()
    return ok
  }

  public func beginStop(reason: String? = nil) -> BeginStopOutcome {
    let out: BeginStopOutcome = locked {
      switch state {
      case .STOPPED: return .ALREADY_STOPPED
      case .STOPPING: return .ALREADY_STOPPING
      case .STARTING:
        releaseLocks(force: false)
        enter(.STOPPED, reason)
        return .CANCELLED_STARTING
      case .RUNNING:
        enter(.STOPPING, reason)
        return .ENTERED_STOPPING
      }
    }
    drain()
    return out
  }

  @discardableResult
  public func finishStop(reason: String? = nil) -> Bool {
    let ok: Bool = locked {
      switch state {
      case .STOPPED:
        releaseLocks(force: false)
        return false
      case .STARTING, .STOPPING:
        releaseLocks(force: false)
        enter(.STOPPED, reason)
        return true
      case .RUNNING:
        enter(.STOPPING, reason)
        releaseLocks(force: false)
        enter(.STOPPED, reason)
        return true
      }
    }
    drain()
    return ok
  }

  @discardableResult
  public func failRunning(_ reason: EngineErrorReason, message: String) -> Bool {
    let ok: Bool = locked {
      let code = reason.code
      switch state {
      case .STOPPED:
        return false
      case .STARTING:
        releaseLocks(force: false)
        let now = clockMs()
        pending.append(.errorOccurred(code: code, message: message, tsMs: now))
        enter(.STOPPED, code, now)
        return true
      case .RUNNING:
        let now = clockMs()
        pending.append(.errorOccurred(code: code, message: message, tsMs: now))
        enter(.STOPPING, code, now)
        releaseLocks(force: false)
        enter(.STOPPED, code)
        return true
      case .STOPPING:
        let now = clockMs()
        pending.append(.errorOccurred(code: code, message: message, tsMs: now))
        releaseLocks(force: false)
        enter(.STOPPED, code, now)
        return true
      }
    }
    drain()
    return ok
  }

  // Must hold guardLock.
  private func enter(_ s: EngineState, _ reason: String?, _ at: Int64? = nil) {
    let now = at ?? clockMs()
    state = s
    sinceMs = now
    pending.append(.stateChanged(state: s, reason: reason, tsMs: now))
  }

  // Must hold guardLock.
  private func releaseLocks(force: Bool) {
    if locksHeld || force {
      locksHeld = false
      try? lockSet.release()
    }
  }

  private func locked<T>(_ body: () -> T) -> T {
    guardLock.lock()
    defer { guardLock.unlock() }
    return body()
  }

  private func drain() {
    emitLock.lock()
    defer { emitLock.unlock() }
    while true {
      let next: (EngineEvent, [(EngineEvent) -> Void])? = locked {
        if pending.isEmpty { return nil }
        return (pending.removeFirst(), listenerOrder.compactMap { listeners[$0] })
      }
      guard let (event, ls) = next else { break }
      for l in ls { l(event) }
    }
  }
}
