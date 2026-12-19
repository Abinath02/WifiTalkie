// The JS bridge on iOS: the same functions, events and answers as WtEngineModule.kt. It only
// unpacks arguments; everything else happens in EngineRuntime (WtEngineCore).
//
// Missing here until their slices land (listed in src/services/__tests__/iosBridgeParity.test.ts):
// files, black box, map, SOS and man-down, notifications, the phone console.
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
  private let audio: AudioPipeline

  private init() {
    let queue = DispatchEngineQueue()
    let permissions = self.permissions
    let clock = MonotonicClock()
    let settings = DefaultsStore()
    runtime = EngineRuntime(
      EngineEnvironment(
        queue: queue, clock: clock, random: SystemRandom(), udp: BsdUdpSocket(queue.raw),
        tcp: NwTcpTransport(queue.raw), discovery: BonjourDiscovery(queue.raw), network: LanWatch(queue.raw),
        settings: settings, locks: NoLocks(), permissions: { permissions.current() },
        osVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion,
        wallMs: { Int64(Date().timeIntervalSince1970 * 1_000) }))
    audio = AudioPipeline(queue: queue, clock: clock, settings: settings, device: AppleAudio())
    audio.host = runtime
    runtime.audio = audio
  }
}

public final class WtEngineModule: Module {
  private var unsubscribe: (() -> Void)?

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
      self.unsubscribe?()
      self.unsubscribe = self.engine.addListener { [weak self] payload in
        self?.sendEvent("onEngineEvent", payload)
      }
    }

    OnDestroy {
      self.unsubscribe?()
      self.unsubscribe = nil
    }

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
      EngineHost.shared.permissions.askForMicrophone {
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
  }
}
