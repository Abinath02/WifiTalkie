// The phone-side pieces of the engine that are not sockets: the engine queue, clock, random
// numbers, settings, permissions and the LAN address. The logic lives in WtEngineCore.
import AVFoundation
import Foundation
import Network
import UserNotifications

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

private final class WorkItemTimer: EngineTimer {
  private let item: DispatchWorkItem
  init(_ item: DispatchWorkItem) { self.item = item }
  func cancel() { item.cancel() }
}

final class DispatchEngineQueue: EngineQueue {
  let raw = DispatchQueue(label: "wt-engine", qos: .userInitiated)

  func post(_ block: @escaping () -> Void) { raw.async(execute: block) }

  func after(_ delayMs: Int64, _ block: @escaping () -> Void) -> EngineTimer {
    let item = DispatchWorkItem(block: block)
    raw.asyncAfter(deadline: .now() + .milliseconds(Int(delayMs)), execute: item)
    return WorkItemTimer(item)
  }

  func sync<T>(_ block: () -> T) -> T { raw.sync(execute: block) }
}

/// Monotonic time that keeps counting while the phone sleeps (Android's elapsedRealtime).
final class MonotonicClock: EngineClock {
  func nowMs() -> Int64 { Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1_000_000) }
}

/// The system generator is cryptographically secure on Apple platforms.
final class SystemRandom: EngineRandom {
  func bytes(_ n: Int) -> [UInt8] {
    var g = SystemRandomNumberGenerator()
    return (0..<n).map { _ in UInt8.random(in: .min ... .max, using: &g) }
  }
}

final class DefaultsStore: SettingsStore {
  private let defaults = UserDefaults.standard
  func string(_ key: String) -> String? { defaults.string(forKey: key) }
  func setString(_ key: String, _ value: String?) {
    if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
  }
  func int(_ key: String) -> Int64? { (defaults.object(forKey: key) as? NSNumber)?.int64Value }
  func setInt(_ key: String, _ value: Int64?) {
    if let value { defaults.set(NSNumber(value: value), forKey: key) } else { defaults.removeObject(forKey: key) }
  }
}

/// iOS has no wake lock or multicast lock. What keeps the engine alive in the background is the
/// running audio session (AppleAudio).
final class NoLocks: LockSet {
  func acquire() throws {}
  func release() throws {}
}

final class ApplePermissions {
  private let lock = NSLock()
  private var notifications = false

  init() { refresh() }

  /// Notification permission can only be read asynchronously, so the last answer is kept.
  func refresh() {
    UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
      guard let self else { return }
      self.lock.lock()
      self.notifications = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
      self.lock.unlock()
    }
  }

  func current() -> EnginePermissions {
    lock.lock()
    defer { lock.unlock() }
    return EnginePermissions(recordAudio: Self.microphoneGranted, postNotifications: notifications)
  }

  static var microphoneGranted: Bool {
    if #available(iOS 17.0, *) { return AVAudioApplication.shared.recordPermission == .granted }
    return AVAudioSession.sharedInstance().recordPermission == .granted
  }

  /// For chat and SOS alerts. Asked once by the system; the engine does not wait for the answer.
  func askForNotifications() {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { [weak self] _, _ in
      self?.refresh()
    }
  }

  /// Shows the system question the first time; afterwards it answers at once.
  func askForMicrophone(_ done: @escaping () -> Void) {
    if #available(iOS 17.0, *) {
      AVAudioApplication.requestRecordPermission { _ in done() }
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission { _ in done() }
    }
  }
}

/// Reports the LAN address after every network path change.
final class LanWatch: NetworkWatch {
  private static let settleMs = 1_500
  private let queue: DispatchQueue
  private var monitor: NWPathMonitor?

  init(_ queue: DispatchQueue) { self.queue = queue }

  func currentIPv4() -> String? { LanAddress.pick(Self.interfaceAddresses()) }

  func start(onChange: @escaping (String?) -> Void) {
    stop()
    let m = NWPathMonitor()
    monitor = m
    m.pathUpdateHandler = { [weak self, weak m] _ in
      guard let self, let m, self.monitor === m else { return }
      onChange(self.currentIPv4())
      // DHCP may hand out the address a moment after the path changed.
      self.queue.asyncAfter(deadline: .now() + .milliseconds(Self.settleMs)) { [weak self, weak m] in
        guard let self, let m, self.monitor === m else { return }
        onChange(self.currentIPv4())
      }
    }
    m.start(queue: queue)
  }

  func stop() {
    monitor?.cancel()
    monitor = nil
  }

  /// IPv4 addresses of the interfaces that are up.
  static func interfaceAddresses() -> [(interface: String, ip: String)] {
    var head: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&head) == 0 else { return [] }
    defer { freeifaddrs(head) }
    var out: [(interface: String, ip: String)] = []
    var next = head
    while let entry = next {
      next = entry.pointee.ifa_next
      let up = Int32(bitPattern: entry.pointee.ifa_flags) & (IFF_UP | IFF_RUNNING) == (IFF_UP | IFF_RUNNING)
      guard up, let address = entry.pointee.ifa_addr, let ip = ipv4Text(address) else { continue }
      out.append((String(cString: entry.pointee.ifa_name), ip))
    }
    return out
  }
}

/// "a.b.c.d" of an IPv4 socket address, nil for any other family.
func ipv4Text(_ address: UnsafePointer<sockaddr>) -> String? {
  guard address.pointee.sa_family == sa_family_t(AF_INET) else { return nil }
  return address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { p in
    var raw = p.pointee.sin_addr
    var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
    guard inet_ntop(AF_INET, &raw, &text, socklen_t(INET_ADDRSTRLEN)) != nil else { return nil }
    return String(cString: text)
  }
}
