// The JS bridge on iOS: the same functions, events and answers as WtEngineModule.kt. It only
// unpacks arguments; everything else happens in WtEngineCore. The few functions iOS has no
// counterpart for are listed in src/services/__tests__/iosBridgeParity.test.ts.
import ExpoModulesCore
import Foundation

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

/// One engine per process: it outlives the Expo module, which a JS reload replaces.
final class EngineHost {
  static let shared = EngineHost()

  let permissions = ApplePermissions()
  let runtime: EngineRuntime
  let blobs: BlobStore
  let files: FileImports
  let maps: MapFiles
  let settings: SettingsStore
  private let audio: AudioPipeline

  private init() {
    let queue = DispatchEngineQueue()
    let permissions = self.permissions
    let clock = MonotonicClock()
    let settings = DefaultsStore()
    let alerts = AppleAlerts(permissions)
    let wallMs = { Int64(Date().timeIntervalSince1970 * 1_000) }
    self.settings = settings
    blobs = BlobStore(dir: DataFolder.url("wt_blobs"))
    files = FileImports(store: blobs, shareDir: DataFolder.share)
    maps = MapFiles(dir: DataFolder.url("wt_maps"), readMbtiles: SqliteMbtiles.read, wallMs: wallMs)
    runtime = EngineRuntime(
      EngineEnvironment(
        queue: queue, clock: clock, random: SystemRandom(), udp: BsdUdpSocket(queue.raw),
        tcp: NwTcpTransport(queue.raw), discovery: BonjourDiscovery(queue.raw), network: LanWatch(queue.raw),
        settings: settings, counters: KeychainSettings(service: "wt.counters"), locks: NoLocks(),
        features: EngineFeatures(
          blackbox: BlackboxStore(dir: DataFolder.url("wt_blackbox")), motion: AppleMotion(queue.raw), alerts: alerts,
          console: AppleConsole(queue.raw, dir: DataFolder.url("wt_console"), blobs: blobs)),
        permissions: { permissions.current() },
        osVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion, wallMs: wallMs))
    audio = AudioPipeline(queue: queue, clock: clock, settings: settings, device: AppleAudio())
    audio.host = runtime
    runtime.audio = audio
    alerts.onImOk = { [weak runtime] in runtime?.safety.imOk() }
  }
}

public final class WtEngineModule: Module {
  private var unsubscribe: [() -> Void] = []

  private var host: EngineHost { EngineHost.shared }
  private var engine: EngineRuntime { EngineHost.shared.runtime }

  #if DEBUG
    private static let isDebugBuild = true
  #else
    private static let isDebugBuild = false
  #endif

  private static let invalidParams = JsValue.err("INVALID_PARAMS")
  private static let devOnly = JsValue.err("DEV_ONLY")

  public func definition() -> ModuleDefinition {
    Name("WtEngine")

    Events("onEngineEvent", "onConsoleEvent")

    OnCreate {
      self.unsubscribeAll()
      self.unsubscribe = [
        self.engine.addListener { [weak self] in self?.sendEvent("onEngineEvent", $0) },
        self.engine.console.addListener { [weak self] in self?.sendEvent("onConsoleEvent", $0) },
      ]
    }

    OnDestroy { self.unsubscribeAll() }

    OnAppEntersForeground {
      EngineHost.shared.permissions.refresh()
      self.engine.onAppForeground()
    }

    Function("ping") { () -> String in
      self.sendEvent(
        "onEngineEvent",
        [
          "type": "ping_ack", "message": "Engine bridge ready", "platform": "ios",
          "timestampMs": Int64(Date().timeIntervalSince1970 * 1_000),
        ])
      return "pong"
    }

    Function("getStatus") { () -> [String: Any] in
      self.engine.getStatus()
    }

    Function("getNetSnapshot") { () -> [String: Any] in
      self.engine.getNetSnapshot()
    }

    // The notification texts in the options are for Android's foreground service.
    AsyncFunction("start") { (_: [String: Any]?, promise: Promise) in
      self.host.permissions.askForMicrophone {
        self.host.permissions.askForNotifications()
        self.engine.start { promise.resolve($0) }
      }
    }

    AsyncFunction("stop") { (promise: Promise) in
      self.engine.stop { promise.resolve($0) }
    }

    AsyncFunction("setLocalIdentity") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let peer = p.string("peerIdHex"), let team = p.string("teamIdHex"),
        let short = p.string("shortIdHex") ?? (peer.count >= 16 ? String(peer.prefix(16)) : nil)
      else { return promise.resolve(Self.invalidParams) }
      self.engine.setLocalIdentity(
        peerIdHex: peer, shortIdHex: short, teamIdHex: team,
        defaultPriority: p.int("defaultPriority") ?? p.int("priority") ?? 0
      ) { promise.resolve($0) }
    }

    AsyncFunction("setRoomKey") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let room = p.int("roomId"), let epoch = p.int("keyEpoch"), let key = p.string("keyHex") else {
        return promise.resolve(Self.invalidParams)
      }
      self.engine.setRoomKey(roomId: room, keyEpoch: epoch, keyHex: key) { promise.resolve($0) }
    }

    AsyncFunction("removeRoomKey") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let room = p.room() else { return promise.resolve(JsValue.ok) }
      self.engine.removeRoomKey(roomId: room, keyEpoch: p.int("keyEpoch")) { promise.resolve($0) }
    }

    AsyncFunction("startDiscovery") { (promise: Promise) in
      self.engine.startDiscovery { promise.resolve($0) }
    }

    AsyncFunction("stopDiscovery") { (promise: Promise) in
      self.engine.stopDiscovery { promise.resolve($0) }
    }

    // Phone hub bridge (ADR-052).
    AsyncFunction("setStaticPeers") { (params: [String: Any], promise: Promise) in
      let peers = JsArgs(params).maps("peers").compactMap { m -> (peerIdHex: String, host: String, port: Int64)? in
        guard let id = m.string("peerIdHex"), let host = m.string("host"), let port = m.int("port") else { return nil }
        return (id, host, port)
      }
      self.engine.setStaticPeers(peers) { promise.resolve($0) }
    }

    AsyncFunction("setHubLinks") { (params: [String: Any], promise: Promise) in
      self.engine.setHubLinks(JsArgs(params).strings("linkIds")) { promise.resolve($0) }
    }

    AsyncFunction("getHubRelayStats") { (promise: Promise) in
      self.engine.hubRelayStats { promise.resolve($0) }
    }

    AsyncFunction("connectLink") { (params: [String: Any], promise: Promise) in
      guard let peer = JsArgs(params).string("peerIdHex") else { return promise.resolve(Self.invalidParams) }
      self.engine.connectLink(peerIdHex: peer) { promise.resolve($0) }
    }

    AsyncFunction("sendHandshakeFrame") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let link = p.string("linkId"), let frame = p.string("frameHex") else {
        return promise.resolve(Self.invalidParams)
      }
      self.engine.sendHandshakeFrame(linkId: link, frameHex: frame) { promise.resolve($0) }
    }

    AsyncFunction("setSessionKeys") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let link = p.string("linkId"), let role = p.string("role"), let send = p.string("sendKeyHex"),
        let recv = p.string("recvKeyHex")
      else { return promise.resolve(Self.invalidParams) }
      self.engine.setSessionKeys(
        linkId: link, role: role, sendKeyHex: send, recvKeyHex: recv, peerIdHex: p.string("peerIdHex")
      ) { promise.resolve($0) }
    }

    AsyncFunction("sendMessage") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let link = p.string("linkId"), let message = p.string("messageHex") else {
        return promise.resolve(Self.invalidParams)
      }
      self.engine.sendMessage(linkId: link, messageHex: message) { promise.resolve($0) }
    }

    AsyncFunction("closeLink") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let link = p.string("linkId") else { return promise.resolve(JsValue.ok) }
      self.engine.closeLink(linkId: link, reason: p.string("reason")) { promise.resolve($0) }
    }

    AsyncFunction("setPeerAuthenticated") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let peer = p.string("peerIdHex"), let authenticated = p.bool("authenticated") else {
        return promise.resolve(Self.invalidParams)
      }
      self.engine.setPeerAuthenticated(peerIdHex: peer, authenticated: authenticated) { promise.resolve($0) }
    }

    // Listen/talk channel (ADR-038).
    Function("getListenRoom") { () -> Double? in
      self.engine.getListenRoom().map(Double.init)
    }

    AsyncFunction("setListenRoom") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      let room = p.room()
      if room == nil && !p.isNull("roomId") { return promise.resolve(Self.invalidParams) }
      self.engine.setListenRoom(room) { promise.resolve($0) }
    }

    Function("getPttFeedbackOptions") { () -> [String: Any] in
      self.engine.feedbackOptions()
    }

    AsyncFunction("setPttFeedbackOptions") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      self.engine.setFeedbackOptions(
        tones: p.bool("tones"), haptics: p.bool("haptics"), overBeep: p.bool("overBeep")
      ) { promise.resolve($0) }
    }

    Function("getVoiceOptions") { () -> [String: Any] in
      self.engine.voiceOptions()
    }

    AsyncFunction("setVoiceOptions") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      self.engine.setVoiceOptions(
        noiseSuppression: p.bool("noiseSuppression"), silenceTrim: p.bool("silenceTrim"), vox: p.bool("vox")
      ) { promise.resolve($0) }
    }

    // Only press and release cross the bridge, never audio.
    AsyncFunction("pttDown") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let room = p.room() else { return promise.resolve(Self.invalidParams) }
      self.engine.pttDown(roomId: room, priority: p.int("priority")) { promise.resolve($0) }
    }

    AsyncFunction("pttUp") { (params: [String: Any], promise: Promise) in
      guard let room = JsArgs(params).room() else { return promise.resolve(Self.invalidParams) }
      self.engine.pttUp(roomId: room) { promise.resolve($0) }
    }

    AsyncFunction("devPttDown") { (params: [String: Any], promise: Promise) in
      guard Self.isDebugBuild else { return promise.resolve(Self.devOnly) }
      let p = JsArgs(params)
      guard let room = p.room() else { return promise.resolve(Self.invalidParams) }
      self.engine.devPttDown(
        roomId: room, priority: p.int("priority"), delayMs: p.int("delayMs") ?? 0, holdMs: p.int("holdMs") ?? 0
      ) { promise.resolve($0) }
    }

    AsyncFunction("devPttUp") { (params: [String: Any], promise: Promise) in
      guard Self.isDebugBuild else { return promise.resolve(Self.devOnly) }
      guard let room = JsArgs(params).room() else { return promise.resolve(Self.invalidParams) }
      self.engine.pttUp(roomId: room) { promise.resolve($0) }
    }

    AsyncFunction("devSendFloorTest") { (params: [String: Any], promise: Promise) in
      guard Self.isDebugBuild else { return promise.resolve(Self.devOnly) }
      let p = JsArgs(params)
      guard let room = p.room() else { return promise.resolve(Self.invalidParams) }
      self.engine.devPttDown(
        roomId: room, priority: p.int("priority"), delayMs: 0, holdMs: p.int("holdMs") ?? 250
      ) { promise.resolve($0) }
    }

    AsyncFunction("devStartSyntheticVoice") { (params: [String: Any], promise: Promise) in
      guard Self.isDebugBuild else { return promise.resolve(Self.devOnly) }
      guard let room = JsArgs(params).room() else { return promise.resolve(Self.invalidParams) }
      self.engine.devStartSyntheticVoice(roomId: room) { promise.resolve($0) }
    }

    AsyncFunction("devStopSyntheticVoice") { (params: [String: Any], promise: Promise) in
      guard Self.isDebugBuild, let room = JsArgs(params).room() else { return promise.resolve(JsValue.ok) }
      self.engine.devStopSyntheticVoice(roomId: room) { promise.resolve($0) }
    }

    AsyncFunction("devResetVoiceRxStats") { (promise: Promise) in
      guard Self.isDebugBuild else { return promise.resolve(JsValue.ok) }
      self.engine.devResetVoiceRxStats { promise.resolve($0) }
    }

    // Web console served by this phone (ADR-053).
    AsyncFunction("startConsole") { (params: [String: Any], promise: Promise) in
      self.engine.console.start(port: JsArgs(params).int("port") ?? 7_400) { promise.resolve($0) }
    }

    AsyncFunction("stopConsole") { (promise: Promise) in
      self.engine.console.stop { promise.resolve($0) }
    }

    Function("getConsoleInfo") { () -> [String: Any]? in
      self.engine.console.info()
    }

    Function("consoleRespond") { (params: [String: Any]) -> Bool in
      let p = JsArgs(params)
      guard let id = p.int("id") else { return false }
      self.engine.console.respond(id: id, status: p.int("status") ?? 500, body: p.string("body") ?? "{}")
      return true
    }

    Function("consoleNotify") { (params: [String: Any]) -> Bool in
      if let topic = JsArgs(params).string("topic") { self.engine.console.notify(topic) }
      return true
    }

    Function("setConsoleNames") { (params: [String: Any]) -> Bool in
      self.engine.console.setNames((params["names"] as? [String: Any])?.compactMapValues { $0 as? String } ?? [:])
      return true
    }

    Function("getWifiInfo") { () -> [String: Any] in
      PhoneFeatures.wifiInfo()
    }

    // Files (ADR-044).
    AsyncFunction("blobStat") { (hash: String) -> [String: Any] in
      self.host.files.stat(hash)
    }

    AsyncFunction("blobRead") { (params: [String: Any]) -> [String: Any] in
      let p = JsArgs(params)
      guard let hash = p.string("hash"), let offset = p.int("offset"), let length = p.int("length"),
        let bytes = self.host.blobs.read(hash, offset: offset, length: Int(length))
      else { return ["ok": false] }
      return ["ok": true, "hex": ProtocolHelpers.bytesToHex(bytes)]
    }

    AsyncFunction("blobBegin") { (params: [String: Any]) -> Bool in
      let p = JsArgs(params)
      guard let hash = p.string("hash"), let size = p.int("size") else { return false }
      return self.host.blobs.begin(hash, size: size)
    }

    AsyncFunction("blobWrite") { (params: [String: Any]) -> Bool in
      let p = JsArgs(params)
      guard let hash = p.string("hash"), let offset = p.int("offset"), let hex = p.string("hex"),
        let bytes = ProtocolHelpers.hexToBytes(hex)
      else { return false }
      return self.host.blobs.write(hash, offset: offset, bytes: bytes)
    }

    AsyncFunction("blobFinish") { (hash: String) -> Bool in
      self.host.blobs.finish(hash)
    }

    AsyncFunction("blobList") { () -> [[String: Any]] in
      self.host.files.list()
    }

    AsyncFunction("blobRemove") { (hash: String) -> Bool in
      self.host.blobs.remove(hash)
    }

    AsyncFunction("blobClear") { () -> Int in
      self.host.files.clear()
    }

    AsyncFunction("blobImportImage") { (params: [String: Any]) -> [String: Any] in
      let p = JsArgs(params)
      guard let uri = p.string("uri") else { return Self.invalidParams }
      defer { DataFolder.dropPickerCopy(uri) }
      return self.host.files.importImage(uri: uri, maxEdge: p.int("maxEdge"), quality: p.int("quality"))
    }

    AsyncFunction("blobImportFile") { (params: [String: Any]) -> [String: Any] in
      guard let uri = JsArgs(params).string("uri") else { return Self.invalidParams }
      defer { DataFolder.dropPickerCopy(uri) }
      return self.host.files.importFile(uri: uri)
    }

    AsyncFunction("blobShare") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let hash = p.string("hash") else { return promise.resolve(Self.invalidParams) }
      self.share(self.host.files.shareCopy(hash: hash, name: p.string("name") ?? "file"), promise)
    }

    // Recorded talks (ADR-045).
    Function("getBlackboxEnabled") { () -> Bool in
      self.engine.blackbox.enabled
    }

    AsyncFunction("setBlackboxEnabled") { (params: [String: Any], promise: Promise) in
      guard let enabled = JsArgs(params).bool("enabled") else { return promise.resolve(Self.invalidParams) }
      self.engine.setBlackboxEnabled(enabled) { promise.resolve($0) }
    }

    AsyncFunction("blackboxList") { () -> [String: Any] in
      self.engine.blackbox.list()
    }

    AsyncFunction("blackboxPlay") { (params: [String: Any], promise: Promise) in
      guard let id = JsArgs(params).string("id") else { return promise.resolve(Self.invalidParams) }
      self.engine.playBurst(id) { promise.resolve($0) }
    }

    Function("blackboxStop") { () -> Bool in
      self.engine.stopBurst()
      return true
    }

    Function("blackboxPlaybackState") { () -> [String: Any] in
      self.engine.burstState()
    }

    AsyncFunction("blackboxDelete") { (params: [String: Any], promise: Promise) in
      let id = JsArgs(params).string("id")
      if id == nil { self.host.files.clearShareCopy() }
      self.engine.deleteBurst(id) { promise.resolve($0) }
    }

    // One Ogg Opus file of the chosen recordings, in the given order (ADR-075).
    AsyncFunction("blackboxShare") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      let parts = p.maps("parts").compactMap { m in
        m.string("id").map { ExportPart(id: $0, label: m.string("label") ?? "") }
      }
      if parts.isEmpty { return promise.resolve(Self.invalidParams) }
      let name = p.string("name") ?? "recording.ogg"
      self.share(self.host.files.shareRecordings(parts, from: self.engine.blackbox.store, name: name), promise)
    }

    // Map (ADR-046).
    Function("mapInit") { () -> Bool in
      PhoneFeatures.limitMapRequests()
    }

    Function("isLocationEnabled") { () -> Bool in
      PhoneFeatures.locationEnabled
    }

    Function("getMapPrefs") { () -> [String: Any] in
      MapPrefs.map(self.host.settings)
    }

    Function("setMapPrefs") { (params: [String: Any]) -> Bool in
      let p = JsArgs(params)
      MapPrefs.set(self.host.settings, shareLocation: p.bool("shareLocation"), baseMap: p.string("baseMap"))
      return true
    }

    AsyncFunction("mapImportFile") { (params: [String: Any]) -> [String: Any] in
      guard let uri = JsArgs(params).string("uri") else { return Self.invalidParams }
      defer { DataFolder.dropPickerCopy(uri) }
      return self.host.maps.importFile(uri: uri)
    }

    AsyncFunction("mapListFiles") { () -> [String: Any] in
      ["ok": true, "files": self.host.maps.list()]
    }

    AsyncFunction("mapDeleteFile") { (params: [String: Any]) -> [String: Any] in
      guard let id = JsArgs(params).string("id") else { return Self.invalidParams }
      return ["ok": self.host.maps.delete(id)]
    }

    // Runs on Expo's background queue. Its arguments and result are secret: never log them.
    AsyncFunction("derivePasswordKey") { (params: [String: Any]) -> String? in
      Scrypt.derivePasswordKey(JsArgs(params))
    }

    // Man-down, SOS and message alerts (ADR-041, ADR-042).
    Function("getManDownEnabled") { () -> Bool in
      self.engine.safety.manDownEnabled
    }

    AsyncFunction("setManDownEnabled") { (params: [String: Any], promise: Promise) in
      guard let enabled = JsArgs(params).bool("enabled") else { return promise.resolve(Self.invalidParams) }
      self.engine.safety.setManDownEnabled(enabled)
      promise.resolve(JsValue.ok)
    }

    Function("safetyImOk") { () -> Bool in
      self.engine.safety.imOk()
      return true
    }

    AsyncFunction("postSosAlarm") { (params: [String: Any], promise: Promise) in
      promise.resolve(Self.alert(params, self.engine.safety.postSos))
    }

    Function("cancelSosAlarm") { (key: Int) -> Bool in
      self.engine.safety.cancelSos(key: Int64(key))
      return true
    }

    AsyncFunction("postEvacuationAlarm") { (params: [String: Any], promise: Promise) in
      let p = JsArgs(params)
      guard let title = p.string("title"), let text = p.string("text") else {
        return promise.resolve(Self.invalidParams)
      }
      promise.resolve(self.engine.safety.postEvacuation(title: title, text: text))
    }

    Function("cancelEvacuationAlarm") { () -> Bool in
      self.engine.safety.cancelEvacuation()
      return true
    }

    AsyncFunction("postMessageNotification") { (params: [String: Any], promise: Promise) in
      promise.resolve(Self.alert(params, self.engine.safety.postMessage))
    }

    Function("cancelMessageNotifications") { () -> Bool in
      self.engine.safety.cancelMessages()
      return true
    }

    // Due-back reminders (ADR-063). Replaces the whole list. Text is chat content.
    AsyncFunction("setReminders") { (params: [String: Any], promise: Promise) in
      promise.resolve(self.engine.safety.setReminders(JsArgs(params)))
    }
  }

  private func unsubscribeAll() {
    for u in unsubscribe { u() }
    unsubscribe = []
  }

  /// `copy` is nil when there was nothing to share.
  private func share(_ copy: URL?, _ promise: Promise) {
    guard let copy else { return promise.resolve(JsValue.err("MISSING")) }
    DispatchQueue.main.async {
      let shown = PhoneFeatures.share(copy, from: self.appContext?.utilities?.currentViewController())
      promise.resolve(shown ? JsValue.ok : JsValue.err("SHARE_FAILED"))
    }
  }

  private static func alert(_ params: [String: Any], _ post: (Int64, String, String) -> JsMap) -> JsMap {
    let p = JsArgs(params)
    guard let key = p.int("key"), let title = p.string("title"), let text = p.string("text") else { return invalidParams }
    return post(key, title, text)
  }
}
