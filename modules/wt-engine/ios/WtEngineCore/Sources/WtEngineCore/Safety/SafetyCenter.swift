// Man-down monitor, SOS alarms and message alerts (Kotlin twins: ManDownMonitor.kt,
// SafetyNotifications.kt, NotificationHelper.kt; ADR-041, ADR-042). Public functions may be called
// from any thread, the rest runs on the engine queue.
//
//   idle -> (no movement, or a fall) prealarm: alert with "I'm OK" for `countdownMs`
//        -> (no answer) triggered: JS sends the SOS
//   "I'm OK" returns to idle at any point.
import Foundation

/// The accelerometer in m/s², about 50 times a second on the engine queue.
public protocol MotionSensor: AnyObject {
  /// False when the phone has none.
  func start(_ onSample: @escaping (_ x: Double, _ y: Double, _ z: Double) -> Void) -> Bool
  func stop()
}

public enum AlertKind: Equatable, Sendable {
  /// Chat. Not shown while the app is in front.
  case message
  /// The man-down countdown, with an "I'm OK" button.
  case prealarm
  case alarm
}

public protocol AlertPoster: AnyObject {
  /// Shows or replaces the alert `id`. False when the user switched notifications off.
  func post(id: String, kind: AlertKind, title: String, text: String) -> Bool
  /// Shows it after `inMs`, also when the app was closed. False when notifications are off.
  func schedule(id: String, inMs: Int64, title: String, text: String) -> Bool
  func remove(_ ids: [String])
}

public final class SafetyCenter: @unchecked Sendable {
  public static let countdownMs: Int64 = 30_000
  private static let manDownKey = "wt.manDown"
  private static let prealarmId = "wt.prealarm"
  private static let sosIds: Int64 = 100
  private static let messageIds: Int64 = 1_000
  /// "Everybody out" comes again this often: iOS has no sound that repeats by itself.
  private static let evacuationEveryMs: Int64 = 30_000
  private static let evacuationTimes: Int64 = 20
  private static let remindersKey = "wt.reminders"
  private static let remindersMax = 32
  private static let remindersShownKey = "wt.reminders.shown"
  private static let remindersShownMax = 100

  private enum State { case idle, prealarm, triggered }

  private let queue: EngineQueue
  private let clock: EngineClock
  private let wallMs: () -> Int64
  private let settings: SettingsStore
  private let motion: MotionSensor
  private let alerts: AlertPoster
  private let logic = ManDownLogic()

  /// Set by the runtime.
  var emit: (JsMap) -> Void = { _ in }
  /// Heard although the phone is switched to silent, but only while the engine is online.
  var siren: () -> Void = {}

  private let remindersLock = NSLock()
  private var online = false
  private var running = false
  private var state = State.idle
  private var reason = ManDownLogic.reasonManDown
  private var deadlineMs: Int64 = 0
  private var countdown: EngineTimer?

  init(
    queue: EngineQueue, clock: EngineClock, wallMs: @escaping () -> Int64, settings: SettingsStore,
    motion: MotionSensor, alerts: AlertPoster
  ) {
    self.queue = queue
    self.clock = clock
    self.wallMs = wallMs
    self.settings = settings
    self.motion = motion
    self.alerts = alerts
  }

  // MARK: man-down

  public var manDownEnabled: Bool { settings.int(Self.manDownKey) == 1 }

  public func setManDownEnabled(_ enabled: Bool) {
    settings.setInt(Self.manDownKey, enabled ? 1 : 0)
    queue.post { [self] in if enabled && online { watch() } else if !enabled { unwatch() } }
  }

  public func imOk() {
    queue.post { [self] in
      countdown?.cancel()
      alerts.remove([Self.prealarmId])
      let was = state
      state = .idle
      logic.reset(nowMs: clock.nowMs())
      if was != .idle { emitState("ok") }
    }
  }

  func goOnline() {
    online = true
    if manDownEnabled { watch() }
  }

  func goOffline() {
    online = false
    unwatch()
  }

  private func watch() {
    if running { return }
    logic.reset(nowMs: clock.nowMs())
    state = .idle
    running = motion.start { [weak self] x, y, z in self?.onSample(x, y, z) }
  }

  private func unwatch() {
    guard running else { return }
    running = false
    motion.stop()
    countdown?.cancel()
    if state == .prealarm {
      alerts.remove([Self.prealarmId])
      emitState("ok")
    }
    state = .idle
  }

  private func onSample(_ x: Double, _ y: Double, _ z: Double) {
    guard running, state == .idle, let fired = logic.onSample(nowMs: clock.nowMs(), x: x, y: y, z: z) else { return }
    state = .prealarm
    reason = fired
    deadlineMs = wallMs() + Self.countdownMs
    _ = alerts.post(
      id: Self.prealarmId, kind: .prealarm, title: "Are you OK?",
      text: "\(reasonText) SOS will be sent in \(Self.countdownMs / 1_000) s.")
    siren()
    emitState("prealarm")
    countdown = queue.after(Self.countdownMs) { [weak self] in self?.expired() }
  }

  private func expired() {
    guard running, state == .prealarm else { return }
    state = .triggered
    _ = alerts.post(
      id: Self.prealarmId, kind: .alarm, title: "SOS sent",
      text: "\(reasonText) Your team was alerted. Open WifiTalkie to cancel.")
    emitState("trigger")
  }

  private var reasonText: String {
    reason == ManDownLogic.reasonFall ? "A fall was detected." : "No movement detected."
  }

  private func emitState(_ s: String) {
    emit(["type": "safety", "state": s, "reason": reason, "deadlineMs": deadlineMs, "tsMs": wallMs()])
  }

  // MARK: alerts JS asks for. Their text is chat content or public SOS data, never keys.

  public func postSos(key: Int64, title: String, text: String) -> JsMap {
    queue.post { [self] in siren() }
    let ok = alerts.post(
      id: Self.id("sos", key, Self.sosIds), kind: .alarm, title: String(title.prefix(80)), text: String(text.prefix(300)))
    return ok ? JsValue.ok : JsValue.err("NOTIFICATIONS_OFF")
  }

  public func cancelSos(key: Int64) { alerts.remove([Self.id("sos", key, Self.sosIds)]) }

  /// "Everybody out" (ADR-071): now, then again until cancelled, ten minutes at most. iOS shows the
  /// planned ones also while the app sleeps.
  public func postEvacuation(title: String, text: String) -> JsMap {
    cancelEvacuation()
    queue.post { [self] in siren() }
    let title = String(title.prefix(100))
    let text = String(text.prefix(300))
    guard alerts.post(id: Self.evacuationId(0), kind: .alarm, title: title, text: text) else {
      return JsValue.err("NOTIFICATIONS_OFF")
    }
    for n in 1...Self.evacuationTimes {
      _ = alerts.schedule(id: Self.evacuationId(n), inMs: n * Self.evacuationEveryMs, title: title, text: text)
    }
    return JsValue.ok
  }

  public func cancelEvacuation() { alerts.remove((0...Self.evacuationTimes).map(Self.evacuationId)) }

  private static func evacuationId(_ n: Int64) -> String { "wt.out.\(n)" }

  public func postMessage(key: Int64, title: String, text: String) -> JsMap {
    let ok = alerts.post(
      id: Self.id("msg", key, Self.messageIds), kind: .message, title: String(title.prefix(80)),
      text: String(text.prefix(400)))
    return ok ? JsValue.ok : JsValue.err("NOTIFICATIONS_OFF")
  }

  public func cancelMessages() { alerts.remove((0..<Self.messageIds).map { Self.id("msg", $0, Self.messageIds) }) }

  /// Due-back reminders (ADR-063, Kotlin twin: ReminderScheduler.kt). `items` is the whole list.
  /// iOS keeps the ones handed over, so only new ones are scheduled, and each is shown once, also
  /// when it leaves the list for a while: teammates are left out while this phone is offline.
  public func setReminders(_ args: JsArgs) -> JsMap {
    guard !args.isNull("items") else { return JsValue.err("INVALID_PARAMS") }
    remindersLock.lock()
    defer { remindersLock.unlock() }
    // One line each: id, tab, time in ms.
    var known: [String: Int64] = [:]
    for line in (settings.string(Self.remindersKey) ?? "").split(separator: "\n") {
      let parts = line.split(separator: "\t")
      known[String(parts[0])] = parts.count > 1 ? Int64(parts[1]) ?? 0 : 0
    }
    var shown = (settings.string(Self.remindersShownKey) ?? "").split(separator: "\n").map(String.init)
    let now = wallMs()
    for (id, at) in known where at <= now && !shown.contains(id) { shown.append(id) }
    var kept: [String: Int64] = [:]
    for item in args.maps("items").prefix(Self.remindersMax) {
      guard let raw = item.string("id"), let at = item.int("atMs"), let title = item.string("title"),
        let text = item.string("text")
      else { continue }
      let id = "wt.rem." + raw.prefix(64).replacingOccurrences(of: "\n", with: " ")
        .replacingOccurrences(of: "\t", with: " ")
      if kept[id] != nil || (known[id] == nil && shown.contains(id)) { continue }
      let (wait, overflow) = at.subtractingReportingOverflow(now)
      if overflow { continue }
      if known[id] != nil
        || alerts.schedule(
          id: id, inMs: max(0, wait), title: String(title.prefix(80)), text: String(text.prefix(400)))
      {
        kept[id] = known[id] ?? at
      }
    }
    let gone = known.keys.filter { kept[$0] == nil }
    if !gone.isEmpty { alerts.remove(gone) }
    let lines = kept.map { "\($0.key)\t\($0.value)" }.sorted().joined(separator: "\n")
    settings.setString(Self.remindersKey, lines.isEmpty ? nil : lines)
    shown = shown.suffix(Self.remindersShownMax)
    settings.setString(Self.remindersShownKey, shown.isEmpty ? nil : shown.joined(separator: "\n"))
    return JsValue.ok
  }

  private static func id(_ kind: String, _ key: Int64, _ span: Int64) -> String {
    let r = key % span
    return "wt.\(kind).\(r < 0 ? r + span : r)"
  }
}
