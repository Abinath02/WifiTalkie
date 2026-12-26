// The iPhone pieces behind the features around voice: movement sensor, notifications, the
// console's listeners, the share sheet, the map's network session and the app's data folders.
import CoreLocation
import CoreMotion
import Foundation
import UIKit
import UserNotifications

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

enum DataFolder {
  /// A folder of the app's own data. It stays out of iCloud and computer backups, as on Android.
  static func url(_ name: String) -> URL {
    let fm = FileManager.default
    let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    var dir = base.appendingPathComponent(name, isDirectory: true)
    // Readable while the phone is locked: files and the black box work in the background.
    try? fm.createDirectory(
      at: dir, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? dir.setResourceValues(values)
    return dir
  }

  static var share: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("wt_share")
  }

  /// The document picker leaves a copy in the caches, up to the size of a whole map. Once it is
  /// imported nobody needs it.
  static func dropPickerCopy(_ uri: String) {
    guard let url = FileImports.fileUrl(uri)?.standardizedFileURL,
      url.path.contains("/Library/Caches/DocumentPicker/")
    else { return }
    try? FileManager.default.removeItem(at: url)
  }
}

final class AppleMotion: MotionSensor {
  private static let gravity = 9.80665
  private let manager = CMMotionManager()
  private let operations = OperationQueue()

  init(_ queue: DispatchQueue) { operations.underlyingQueue = queue }

  func start(_ onSample: @escaping (Double, Double, Double) -> Void) -> Bool {
    guard manager.isAccelerometerAvailable else { return false }
    manager.accelerometerUpdateInterval = 0.02
    manager.startAccelerometerUpdates(to: operations) { data, _ in
      guard let a = data?.acceleration else { return }
      onSample(a.x * Self.gravity, a.y * Self.gravity, a.z * Self.gravity)
    }
    return true
  }

  func stop() { manager.stopAccelerometerUpdates() }
}

final class AppleAlerts: NSObject, AlertPoster, UNUserNotificationCenterDelegate {
  private static let prealarm = "wt.prealarm"
  private static let alarm = "wt.alarm"
  private static let reminder = "wt.reminder"
  private static let okAction = "wt.imOk"

  private let center = UNUserNotificationCenter.current()
  private let permissions: ApplePermissions
  /// "I'm OK" was pressed on the alert.
  var onImOk: () -> Void = {}

  init(_ permissions: ApplePermissions) {
    self.permissions = permissions
    super.init()
    let ok = UNNotificationAction(identifier: Self.okAction, title: "I'm OK", options: [])
    center.setNotificationCategories([
      UNNotificationCategory(identifier: Self.prealarm, actions: [ok], intentIdentifiers: []),
      UNNotificationCategory(identifier: Self.alarm, actions: [], intentIdentifiers: []),
      UNNotificationCategory(identifier: Self.reminder, actions: [], intentIdentifiers: []),
    ])
    center.delegate = self
  }

  func post(id: String, kind: AlertKind, title: String, text: String) -> Bool {
    guard permissions.current().postNotifications else { return false }
    let c = UNMutableNotificationContent()
    c.title = title
    c.body = text
    c.sound = .default
    switch kind {
    case .message: break
    case .prealarm: c.categoryIdentifier = Self.prealarm
    case .alarm: c.categoryIdentifier = Self.alarm
    }
    center.add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
    return true
  }

  func schedule(id: String, inMs: Int64, title: String, text: String) -> Bool {
    guard permissions.current().postNotifications else { return false }
    let c = UNMutableNotificationContent()
    c.title = title
    c.body = text
    c.sound = .default
    c.categoryIdentifier = Self.reminder
    let trigger = UNTimeIntervalNotificationTrigger(
      timeInterval: max(1, Double(inMs) / 1_000), repeats: false)
    center.add(UNNotificationRequest(identifier: id, content: c, trigger: trigger))
    return true
  }

  func remove(_ ids: [String]) {
    center.removePendingNotificationRequests(withIdentifiers: ids)
    center.removeDeliveredNotifications(withIdentifiers: ids)
  }

  /// The app is in front: it shows chat itself, but an alarm must not be missed.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    done(notification.request.content.categoryIdentifier.isEmpty ? [] : [.banner, .list, .sound])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler done: @escaping () -> Void
  ) {
    if response.actionIdentifier == Self.okAction { onImOk() }
    done()
  }
}

final class AppleConsole: ConsolePlatform {
  private final class Refused: ConsoleListener {
    func close() {}
  }

  private let queue: DispatchQueue
  private let dir: URL
  let blobs: BlobStore
  private var cache: [String: [UInt8]] = [:]

  init(_ queue: DispatchQueue, dir: URL, blobs: BlobStore) {
    self.queue = queue
    self.dir = dir
    self.blobs = blobs
  }

  func listen(
    ip: String, port: Int, cert: SelfCert?, onReady: @escaping (Bool) -> Void,
    onAccept: @escaping (ByteStream, String?) -> Void
  ) -> ConsoleListener {
    let identity = cert.flatMap(TlsIdentity.make)
    if cert == nil || identity != nil,
      let listener = NwConsoleListener(
        ip: ip, port: port, identity: identity, queue: queue, onReady: onReady, onAccept: onAccept)
    {
      return listener
    }
    queue.async { onReady(false) }
    return Refused()
  }

  func certificate(ip: String, nowMs: Int64) -> SelfCert? { SelfCert.loadOrMake(dir: dir, ip: ip, nowMs: nowMs) }

  /// Not on the engine queue: 10 MB would hold up voice.
  func store(_ bytes: [UInt8], _ done: @escaping (BlobStore.Put?) -> Void) {
    DispatchQueue.global(qos: .userInitiated).async { [blobs, queue] in
      let put = blobs.putBytes(bytes)
      queue.async { done(put) }
    }
  }

  /// The server has checked the path.
  func asset(_ path: String) -> [UInt8]? {
    if let known = cache[path] { return known }
    guard let root = Bundle.main.resourceURL?.appendingPathComponent("ConsoleWeb", isDirectory: true),
      let data = try? Data(contentsOf: root.appendingPathComponent(path))
    else { return nil }
    cache[path] = [UInt8](data)
    return cache[path]
  }
}

enum PhoneFeatures {
  /// MapLibre reads this once, when the first map appears (ADR-046: at most 4 requests at a time).
  static func limitMapRequests() -> Bool {
    // By name: the map library is another pod, which the engine does not depend on.
    let shared = NSSelectorFromString("sharedManager")
    guard let type = NSClassFromString("MLNNetworkConfiguration") as? NSObject.Type, type.responds(to: shared),
      let manager = type.perform(shared)?.takeUnretainedValue() as? NSObject,
      manager.responds(to: NSSelectorFromString("setSessionConfiguration:"))
    else { return false }
    manager.setValue(MapRequestGate.sessionConfiguration(), forKey: "sessionConfiguration")
    return true
  }

  static var locationEnabled: Bool { CLLocationManager.locationServicesEnabled() }

  /// iOS shows the signal strength only to apps with a paid entitlement.
  static func wifiInfo() -> JsMap {
    ["connected": LanWatch.interfaceAddresses().contains { $0.interface == "en0" }]
  }

  static func share(_ file: URL, from controller: UIViewController?) -> Bool {
    guard let controller else { return false }
    let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    if let popover = sheet.popoverPresentationController {
      popover.sourceView = controller.view
      popover.sourceRect = CGRect(x: controller.view.bounds.midX, y: controller.view.bounds.midY, width: 0, height: 0)
      popover.permittedArrowDirections = []
    }
    controller.present(sheet, animated: true)
    return true
  }
}
