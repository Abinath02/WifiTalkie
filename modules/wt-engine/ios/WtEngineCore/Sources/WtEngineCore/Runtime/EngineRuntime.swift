// Swift twin of engine/android/EngineRuntime.kt, without the phone: sockets, Bonjour, the Wi-Fi
// watcher, audio and storage are the protocols of Ports.swift. All state belongs to the engine
// queue; public functions may be called from any other thread and answer through `done`.
import Foundation

public final class EngineRuntime: AudioHost, ConsoleEngine {
  public static let startTimeoutMs: Int64 = 5_000
  public static let statsThrottleMs: Int64 = 500
  public static let peersThrottleMs: Int64 = 250
  static let reviveDelayMs: Int64 = 1_000
  static let syntheticVoiceBytes = 60
  static let devTimedPttMaxMs: Int64 = 60_000
  static let listenRoomKey = "wt.listenRoom"
  /// A console browser talks on this channel with the phone's identity (ADR-053).
  static let consoleTalking = "CONSOLE_TALKING"

  public typealias Done = (JsMap) -> Void

  private struct Identity {
    var peerId: [UInt8]
    var shortId: [UInt8]
    var teamId: [UInt8]
    var priority: UInt8
  }

  /// Everything that exists only while the network is up.
  private final class Net {
    let core: EngineCore
    let tcp: TcpLinkManager
    let relay: HubRelay
    let ticks: TickScheduler
    var instanceName: String?
    var synthetic: [UInt32: EngineTimer] = [:]

    init(core: EngineCore, tcp: TcpLinkManager, relay: HubRelay, ticks: TickScheduler) {
      self.core = core
      self.tcp = tcp
      self.relay = relay
      self.ticks = ticks
    }
  }

  private final class Sink: EngineSink {
    weak var runtime: EngineRuntime?
    func onEvent(_ event: EngineSinkEvent) { runtime?.onSink(event) }
  }

  private let env: EngineEnvironment
  private var queue: EngineQueue { env.queue }
  private let machine: EngineStateMachine
  /// Set before the engine starts; nil means a phone without sound.
  public var audio: EngineAudio?
  public let blackbox: BlackboxRecorder
  public let safety: SafetyCenter
  public let console: ConsoleHost

  private var net: Net?
  private var identity: Identity?
  private var staticPeers: [String: (host: String, port: Int)] = [:]
  private var boundAddress: String?
  private var discoveryDesired = false
  private let directory = PeerDirectory()
  private var startWaiters: [Done] = []
  private var startTimer: EngineTimer?
  /// Tells a late "listening" answer apart from the current start.
  private var startToken = 0
  private var reviving = false

  private let statsGate = EventThrottler(minIntervalMs: statsThrottleMs)
  private let peersGate = EventThrottler(minIntervalMs: peersThrottleMs)
  private var peersTrailing = false
  private let voiceTx = VoiceTxStatsTracker()
  private let cues = FloorCueTracker()
  private var syntheticCounter: UInt8 = 0
  private var listenRoom: UInt32?

  private let listeners = JsListeners()

  public init(_ env: EngineEnvironment) {
    self.env = env
    machine = EngineStateMachine(lockSet: env.locks, clockMs: env.wallMs)
    listenRoom = env.settings.int(Self.listenRoomKey).flatMap { UInt32(exactly: $0) }
    blackbox = BlackboxRecorder(store: env.features.blackbox, settings: env.settings, wallMs: env.wallMs)
    safety = SafetyCenter(
      queue: env.queue, clock: env.clock, wallMs: env.wallMs, settings: env.settings, motion: env.features.motion,
      alerts: env.features.alerts)
    console = ConsoleHost(
      queue: env.queue, clock: env.clock, random: env.random, wallMs: env.wallMs, platform: env.features.console)
    console.engine = self
    safety.emit = { [weak self] in self?.emit($0) }
    safety.siren = { [weak self] in self?.audio?.playSiren() }
    env.udp.onDead = { [weak self] in self?.socketDied() }
    env.tcp.onDead = { [weak self] in self?.socketDied() }
    machine.addListener { [weak self] event in
      switch event {
      case .stateChanged(let state, let reason, let ts):
        var m: JsMap = ["type": "state", "state": state.rawValue, "tsMs": ts]
        if let reason { m["reason"] = reason }
        self?.emit(m)
      case .errorOccurred(let code, let message, let ts):
        self?.emit(["type": "error", "code": code, "message": message, "tsMs": ts])
      }
    }
  }

  // MARK: events and status

  /// `onEngineEvent` payloads. Returns the function that removes the listener.
  public func addListener(_ listener: @escaping (JsMap) -> Void) -> () -> Void { listeners.add(listener) }

  private func emit(_ payload: JsMap) { listeners.emit(payload) }

  public func getStatus() -> JsMap {
    let snap = machine.snapshot()
    let p = env.permissions()
    return [
      "state": snap.state.rawValue, "sinceMs": snap.sinceMs,
      "permissions": [
        "recordAudio": p.recordAudio, "postNotifications": p.postNotifications,
        // iOS has no API to ask about Local Network access; a refusal shows up as an error event.
        "nearbyWifiDevices": true, "localNetwork": true,
      ] as JsMap,
      "batteryOptimizationIgnored": true, "sdkInt": env.osVersion,
    ]
  }

  /// Built on request, not per packet as on Android.
  public func getNetSnapshot() -> JsMap {
    queue.sync { [self] in
      guard let net else { return BridgeMaps.emptySnapshot() }
      var m = statsFields(net)
      m["running"] = true
      m["discoveryActive"] = env.discovery.isActive
      m["udpPort"] = env.udp.localPort
      m["tcpPort"] = net.tcp.localPort
      m["boundAddress"] = JsValue.orNull(boundAddress)
      m["instanceName"] = JsValue.orNull(net.instanceName)
      m["peers"] = net.core.getPeersSnapshot().map(BridgeMaps.peer)
      m["floors"] = net.core.listRoomFloorStates().map(BridgeMaps.floor)
      return m
    }
  }

  private func statsFields(_ net: Net) -> JsMap {
    [
      "stats": BridgeMaps.stats(net.core.getStatsSnapshot()), "tcpStats": BridgeMaps.tcp(net.tcp.stats()),
      "voiceRxStats": net.core.getVoiceRxStatsSnapshot().map(BridgeMaps.voiceRx),
      "voiceTxStats": BridgeMaps.voiceTx(voiceTx.snapshot()),
      "voiceRxAccounting": BridgeMaps.accounting(net.core.getVoiceRxAccountingSnapshot()),
      "audio": JsValue.orNull(audio?.statsMap()), "schedulerWakeups": net.ticks.wakeups,
    ]
  }

  private func emitStats(force: Bool = false) {
    guard let net, force || statsGate.shouldEmit(env.clock.nowMs()) else { return }
    var m = statsFields(net)
    m["type"] = "stats"
    m["tsMs"] = env.wallMs()
    emit(m)
  }

  private func emitPeers() {
    guard let net else { return }
    emit(["type": "peers", "peers": net.core.getPeersSnapshot().map(BridgeMaps.peer), "tsMs": env.wallMs()])
  }

  // MARK: start and stop

  public func start(_ done: @escaping Done) {
    queue.post { [self] in
      if machine.snapshot().state == .RUNNING { return done(JsValue.ok) }
      if !env.permissions().recordAudio {
        let reason = EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED.code
        machine.emitError(code: reason, message: "Microphone permission is required before starting the engine")
        return done(JsValue.err(reason))
      }
      switch machine.beginStart() {
      case .ALREADY_RUNNING: done(JsValue.ok)
      case .ALREADY_STARTING: startWaiters.append(done)
      case .BUSY_STOPPING: done(JsValue.err(EngineErrorReason.SERVICE_START_FAILED.code))
      case .ENTERED_STARTING:
        startWaiters.append(done)
        startTimer = queue.after(Self.startTimeoutMs) { [weak self] in
          self?.failStart("Timed out while opening the network sockets")
        }
        openNetwork()
      }
    }
  }

  public func stop(reason: String? = nil, _ done: @escaping Done) {
    queue.post { [self] in
      _ = machine.beginStop(reason: reason)
      closeNetwork()
      machine.finishStop(reason: reason)
      resolveStart(JsValue.err(EngineErrorReason.SERVICE_START_FAILED.code))
      done(JsValue.ok)
    }
  }

  private func openNetwork() {
    startToken += 1
    let token = startToken
    boundAddress = env.network.currentIPv4()
    discoveryDesired = false
    statsGate.reset()
    peersGate.reset()
    peersTrailing = false
    cues.reset()

    let sink = Sink()
    sink.runtime = self
    let core = EngineCore(
      udpOut: env.udp, clock: env.clock, random: env.random, sink: sink,
      floorSeqStore: SettingsFloorSeqStore(env.counters))
    if let id = identity {
      core.setLocalIdentity(peerId: id.peerId, shortId: id.shortId, defaultPriority: id.priority, teamId: id.teamId)
    }
    let tcp = TcpLinkManager(queue: queue, clock: env.clock, transport: env.tcp) { [weak self] event in
      guard let self, self.startToken == token else { return }
      self.onTcp(event)
    }
    let ticks = TickScheduler(
      queue: queue, clock: env.clock, nextDelay: { [weak core] now in core?.nextTickDelayMs(nowMs: now) },
      onTick: { [weak self, weak core] now in
        core?.onTick(nowMs: now)
        self?.emitStats()
      })
    let relay = HubRelay(
      sendToLink: { [weak tcp] id, message in tcp?.sendMessage(linkId: id, message: message) == .ok },
      relayToLan: { [weak core] wire, count in core?.relayToLan(wire, repeat: count) },
      ingest: { [weak core, weak ticks] wire, linkId in
        core?.onDatagram(srcIp: "", srcPort: 0, bytes: wire, source: linkId)
        ticks?.reschedule()
      })
    core.packetTap = { [weak relay] bytes, type, source in relay?.onPacket(bytes, type, source) }
    net = Net(core: core, tcp: tcp, relay: relay, ticks: ticks)

    guard bindUdp(Int(ProtocolConstants.udpVoiceFloorPort)) else {
      return failStart("Failed to bind the voice socket")
    }
    tcp.start(port: Int(ProtocolConstants.tcpControlPort)) { [weak self] port in
      guard let self, self.startToken == token, self.machine.snapshot().state == .STARTING else { return }
      if port == nil { return self.failStart("Failed to listen for teammates") }
      self.finishStart()
    }
  }

  private func finishStart() {
    startTimer?.cancel()
    startTimer = nil
    guard machine.onStarted() else {
      closeNetwork()
      return resolveStart(JsValue.err(EngineErrorReason.SERVICE_START_FAILED.code))
    }
    env.network.start { [weak self] ip in self?.onAddress(ip) }
    // The address may have changed while the listener came up.
    onAddress(env.network.currentIPv4())
    audio?.prewarm()
    safety.goOnline()
    resolveStart(JsValue.ok)
    console.resume()
  }

  private func failStart(_ message: String) {
    guard machine.snapshot().state == .STARTING else { return }
    closeNetwork()
    machine.failStart(.SERVICE_START_FAILED, message: message)
    resolveStart(JsValue.err(EngineErrorReason.SERVICE_START_FAILED.code))
  }

  private func resolveStart(_ result: JsMap) {
    let waiting = startWaiters
    startWaiters = []
    for w in waiting { w(result) }
  }

  private func closeNetwork() {
    // First, while a talking console can still give the floor back.
    console.suspend()
    safety.goOffline()
    startToken += 1
    startTimer?.cancel()
    startTimer = nil
    discoveryDesired = false
    env.network.stop()
    stopDiscoveryTransport()
    audio?.stopAll()
    cues.reset()
    if let net {
      for t in net.synthetic.values { t.cancel() }
      net.core.packetTap = nil
      net.ticks.cancel()
      net.tcp.stop()
      net.core.clearKeys()
    }
    blackbox.offline()
    net = nil
    env.udp.stop()
    boundAddress = nil
  }

  private func bindUdp(_ port: Int) -> Bool {
    env.udp.start(port: port) { [weak self] ip, srcPort, bytes in
      guard let self, let net = self.net else { return }
      net.core.onDatagram(srcIp: ip, srcPort: srcPort, bytes: bytes)
      net.ticks.reschedule()
      self.emitStats()
    } != nil
  }

  // MARK: Wi-Fi changes

  private func onAddress(_ ip: String?) {
    guard net != nil, ip != boundAddress else { return }
    if ip == nil { networkLost() } else { networkAvailable(ip) }
  }

  /// iOS closes the sockets of a suspended app. Call this when the app is in front again: it
  /// opens whatever is dead, or does nothing.
  public func onAppForeground() {
    queue.post { [self] in revive() }
  }

  /// The system may also tell us only after the app is in front. The delay keeps a socket that
  /// dies at once from being reopened in a tight loop.
  private func socketDied() {
    if reviving { return }
    reviving = true
    let token = startToken
    _ = queue.after(Self.reviveDelayMs) { [weak self] in
      guard let self else { return }
      self.reviving = false
      if self.startToken == token { self.revive() }
    }
  }

  private func revive() {
    guard net != nil, machine.snapshot().state == .RUNNING else { return }
    let ip = env.network.currentIPv4()
    let dead = !env.udp.isAlive || !env.tcp.isAlive || (discoveryDesired && !env.discovery.isActive)
    if dead && ip != nil { networkAvailable(ip) } else { onAddress(ip) }
  }

  private func networkLost() {
    guard let net else { return }
    boundAddress = nil
    net.tcp.closeAll(reason: "NETWORK_CHANGED")
    net.core.onNetworkChanged()
    stopDiscoveryTransport()
    emitPeers()
    emitNetworkChanged(available: false)
    console.resume() // reports that it waits for Wi-Fi
  }

  private func networkAvailable(_ ip: String?) {
    guard let net else { return }
    boundAddress = ip
    net.tcp.closeAll(reason: "NETWORK_CHANGED")
    net.core.onNetworkChanged()
    env.udp.stop()
    if !bindUdp(Int(ProtocolConstants.udpVoiceFloorPort)) {
      machine.emitError(code: "UDP_BIND_FAILED", message: "The voice socket could not be opened again")
    }
    if env.tcp.isAlive {
      restartDiscovery()
    } else {
      // Bonjour announces the control port, so it waits until that port is open.
      stopDiscoveryTransport()
      let token = startToken
      net.tcp.start(port: Int(ProtocolConstants.tcpControlPort)) { [weak self] port in
        guard let self, self.startToken == token else { return }
        if port == nil {
          self.machine.emitError(code: "TCP_LISTEN_FAILED", message: "The control port could not be opened again")
        } else {
          self.restartDiscovery()
        }
      }
    }
    emitNetworkChanged(available: true)
    console.resume()
  }

  private func emitNetworkChanged(available: Bool) {
    emit([
      "type": "networkChanged", "available": available, "boundAddress": JsValue.orNull(boundAddress),
      "tsMs": env.wallMs(),
    ])
    emitStats(force: true)
  }

  // MARK: identity, keys and discovery

  public func setLocalIdentity(
    peerIdHex: String, shortIdHex: String, teamIdHex: String, defaultPriority: Int64, _ done: @escaping Done
  ) {
    guard let peer = Self.hex(peerIdHex, DiscoveryCodec.peerIdBytes) else { return done(JsValue.err("INVALID_PEER_ID")) }
    guard let short = Self.hex(shortIdHex, ProtocolConstants.senderShortIdBytes) else {
      return done(JsValue.err("INVALID_SHORT_ID"))
    }
    guard let team = Self.hex(teamIdHex, DiscoveryCodec.teamIdBytes) else { return done(JsValue.err("INVALID_TEAM_ID")) }
    guard let priority = UInt8(exactly: defaultPriority), priority <= FloorPriority.emergency else {
      return done(JsValue.err("INVALID_PRIORITY"))
    }
    queue.post { [self] in
      identity = Identity(peerId: peer, shortId: short, teamId: team, priority: priority)
      net?.core.setLocalIdentity(peerId: peer, shortId: short, defaultPriority: priority, teamId: team)
      done(JsValue.ok)
    }
  }

  public func setRoomKey(roomId: Int64, keyEpoch: Int64, keyHex: String, _ done: @escaping Done) {
    guard let room = UInt32(exactly: roomId) else { return done(JsValue.err("INVALID_ROOM_ID")) }
    guard let epoch = UInt8(exactly: keyEpoch) else { return done(JsValue.err("INVALID_KEY_EPOCH")) }
    guard var key = Self.hex(keyHex, Aead.aes256KeySize) else { return done(JsValue.err("INVALID_KEY_HEX")) }
    withNet(done, finally: { key.zeroize() }) { net in
      net.core.setRoomKey(roomId: room, keyEpoch: epoch, key: key)
      return JsValue.ok
    }
  }

  public func removeRoomKey(roomId: UInt32, keyEpoch: Int64?, _ done: @escaping Done) {
    queue.post { [self] in
      if let e = keyEpoch {
        if let epoch = UInt8(exactly: e) { net?.core.removeRoomKey(roomId: roomId, keyEpoch: epoch) }
      } else {
        net?.core.removeRoomKey(roomId: roomId)
      }
      done(JsValue.ok)
    }
  }

  public func startDiscovery(_ done: @escaping Done) {
    withNet(done) { [self] _ in
      if identity == nil { return JsValue.err("IDENTITY_NOT_SET") }
      if env.discovery.isActive { return JsValue.ok }
      discoveryDesired = startDiscoveryTransport()
      return discoveryDesired ? JsValue.ok : JsValue.err("DISCOVERY_START_FAILED")
    }
  }

  public func stopDiscovery(_ done: @escaping Done) {
    queue.post { [self] in
      discoveryDesired = false
      stopDiscoveryTransport()
      done(JsValue.ok)
    }
  }

  private func restartDiscovery() {
    stopDiscoveryTransport()
    if discoveryDesired && !startDiscoveryTransport() {
      machine.emitError(code: "DISCOVERY_START_FAILED", message: "Bonjour could not be started again")
    }
  }

  private func startDiscoveryTransport() -> Bool {
    guard let net, let id = identity else { return false }
    let udpPort = env.udp.localPort > 0 ? env.udp.localPort : Int(ProtocolConstants.udpVoiceFloorPort)
    let tcpPort = net.tcp.localPort > 0 ? net.tcp.localPort : Int(ProtocolConstants.tcpControlPort)
    let record = DiscoveryCodec.build(peerId: id.peerId, teamId: id.teamId, udpPort: udpPort, tcpPort: tcpPort)
    let name = DiscoveryCodec.generateInstanceName(env.random)
    directory.clear()
    net.instanceName = name
    let token = startToken
    let ok = env.discovery.start(instanceName: name, port: tcpPort, txt: TxtRecord.encode(DiscoveryCodec.encode(record))) {
      [weak self] event in
      guard let self, self.startToken == token else { return }
      self.onDiscovery(event)
    }
    if !ok { net.instanceName = nil }
    return ok
  }

  private func stopDiscoveryTransport() {
    env.discovery.stop()
    directory.clear()
    net?.instanceName = nil
  }

  private func onDiscovery(_ event: DiscoveryTransportEvent) {
    guard let net else { return }
    switch event {
    case .registered(let name): net.instanceName = name
    case .found(let name, let ip, let txt):
      guard name != net.instanceName, let attributes = TxtRecord.decode(txt),
        case .success(let record) = DiscoveryCodec.decode(attributes)
      else { return }
      let restarted = directory.resolved(name: name, peerIdHex: record.peerIdHex)
      net.core.onPeerDiscovered(record, ip: ip, nsdPresent: true)
      if restarted { net.tcp.probePeerLink(record.peerIdHex) }
    case .lost(let name):
      if let peer = directory.lost(name: name) { net.core.onPeerNsdLost(peer) }
    case .error(let code, let message): machine.emitError(code: code, message: message)
    }
  }

  // MARK: links

  /// Hubs at other sites this phone may dial (ADR-052). Invalid entries are skipped.
  public func setStaticPeers(_ peers: [(peerIdHex: String, host: String, port: Int64)], _ done: @escaping Done) {
    var next: [String: (host: String, port: Int)] = [:]
    for p in peers.prefix(HubRelay.maxHubLinks) {
      let id = p.peerIdHex.lowercased()
      let host = p.host.trimmingCharacters(in: .whitespaces)
      guard DiscoveryCodec.isLowercaseHex(id, DiscoveryCodec.peerIdHexLen), !host.isEmpty, host.count <= 253,
        (1...65535).contains(p.port)
      else { continue }
      next[id] = (host, Int(p.port))
    }
    queue.post { [self] in
      staticPeers = next
      done(["ok": true, "count": next.count])
    }
  }

  public func setHubLinks(_ linkIds: [String], _ done: @escaping Done) {
    queue.post { [self] in
      net?.relay.setHubLinks(linkIds)
      done(JsValue.ok)
    }
  }

  public func hubRelayStats(_ done: @escaping ([JsMap]) -> Void) {
    queue.post { [self] in
      done((net?.relay.stats() ?? []).map { ["linkId": $0.linkId, "udpIn": $0.udpIn, "udpOut": $0.udpOut] })
    }
  }

  public func connectLink(peerIdHex: String, _ done: @escaping Done) {
    let id = peerIdHex.lowercased()
    guard DiscoveryCodec.isLowercaseHex(id, DiscoveryCodec.peerIdHexLen) else { return done(JsValue.err("INVALID_PEER_ID")) }
    withNet(done) { [self] net in
      let result: ConnectResult
      if let peer = net.core.getPeer(id) {
        result = net.tcp.connect(host: peer.ip, port: peer.tcpPort, claimedPeerIdHex: id, lanOnly: true)
      } else if let hub = staticPeers[id] {
        result = net.tcp.connect(host: hub.host, port: hub.port, claimedPeerIdHex: id, lanOnly: false)
      } else {
        return JsValue.err("PEER_NOT_FOUND")
      }
      switch result {
      case .ok(let linkId): return ["ok": true, "linkId": linkId]
      case .err(let reason): return JsValue.err(reason)
      }
    }
  }

  public func sendHandshakeFrame(linkId: String, frameHex: String, _ done: @escaping Done) {
    guard let frame = ProtocolHelpers.hexToBytes(frameHex) else { return done(JsValue.err("INVALID_FRAME")) }
    withNet(done) { Self.map($0.tcp.sendHandshakeFrame(linkId: linkId, frame: frame)) }
  }

  public func setSessionKeys(
    linkId: String, role: String, sendKeyHex: String, recvKeyHex: String, peerIdHex: String?, _ done: @escaping Done
  ) {
    guard var send = Self.hex(sendKeyHex, Aead.aes256KeySize), var recv = Self.hex(recvKeyHex, Aead.aes256KeySize) else {
      return done(JsValue.err(TcpLinkManager.reasonInvalidKeys))
    }
    let peer = peerIdHex?.lowercased()
    if let p = peer, !DiscoveryCodec.isLowercaseHex(p, DiscoveryCodec.peerIdHexLen) {
      return done(JsValue.err("INVALID_PEER_ID"))
    }
    guard let linkRole = LinkRole(rawValue: role) else { return done(JsValue.err(TcpLinkManager.reasonInvalidRole)) }
    let scrub = {
      send.zeroize()
      recv.zeroize()
    }
    withNet(done, finally: scrub) { net in
      Self.map(net.tcp.setSessionKeys(linkId: linkId, role: linkRole, sendKey: send, recvKey: recv, peerIdHex: peer))
    }
  }

  public func sendMessage(linkId: String, messageHex: String, _ done: @escaping Done) {
    guard let message = ProtocolHelpers.hexToBytes(messageHex) else { return done(JsValue.err("INVALID_HEX")) }
    withNet(done) { [self] net in
      let result = net.tcp.sendMessage(linkId: linkId, message: message)
      if result == .ok { emitStats() }
      return Self.map(result)
    }
  }

  public func closeLink(linkId: String, reason: String?, _ done: @escaping Done) {
    queue.post { [self] in
      net?.tcp.closeLink(linkId, reason: reason ?? "CLOSED")
      done(JsValue.ok)
    }
  }

  public func setPeerAuthenticated(peerIdHex: String, authenticated: Bool, _ done: @escaping Done) {
    let id = peerIdHex.lowercased()
    guard DiscoveryCodec.isLowercaseHex(id, DiscoveryCodec.peerIdHexLen) else { return done(JsValue.err("INVALID_PEER_ID")) }
    withNet(done) { [self] net in
      guard net.core.markPeerAuthenticated(id, authenticated) else { return JsValue.err("PEER_NOT_FOUND") }
      emitPeers()
      return JsValue.ok
    }
  }

  private func onTcp(_ event: TcpManagerEvent) {
    guard let net else { return }
    let ts = env.wallMs()
    switch event {
    case .linkOpened(let id, let role, let claimed):
      var m: JsMap = ["type": "linkOpened", "linkId": id, "role": role.rawValue, "tsMs": ts]
      if let claimed { m["claimedPeerIdHex"] = claimed }
      emit(m)
      if role == .responder { emit(["type": "tcp_link", "action": "accepted", "linkId": id, "tsMs": ts]) }
      emitStats()
    case .handshakeFrame(let id, let frame):
      emit(["type": "linkHandshakeFrame", "linkId": id, "frameHex": ProtocolHelpers.bytesToHex(frame), "tsMs": ts])
    case .linkEstablished(let id, let peer):
      var m: JsMap = ["type": "linkEstablished", "linkId": id, "tsMs": ts]
      if let peer {
        net.core.setPeerLinkOpen(peer, open: true)
        m["peerIdHex"] = peer
      }
      emit(m)
      emitStats(force: true)
    case .messageReceived(let id, let message):
      // Tunnelled voice and floor of a hub link end here and never reach JS (ADR-052).
      if net.relay.onLinkMessage(id, message) { return }
      emit(["type": "linkMessage", "linkId": id, "messageHex": ProtocolHelpers.bytesToHex(message), "tsMs": ts])
      emitStats()
    case .linkClosed(let id, let reason, let peer, let wasEstablished):
      net.relay.removeLink(id)
      if let peer {
        // A replaced link's peer lives on in another link, so its Bonjour entry stays.
        let replaced = reason == TcpLinkPolicy.reasonDuplicateLink || reason == TcpLinkPolicy.reasonReplacedByNewerLink
        net.core.setPeerLinkOpen(peer, open: false, clearNsdOnClose: wasEstablished && !replaced)
      }
      emit(["type": "linkClosed", "linkId": id, "reason": reason, "tsMs": ts])
      emit(["type": "tcp_link", "action": "closed", "linkId": id, "reason": reason, "tsMs": ts])
      emitStats()
    case .linkRejected(let reason):
      emit(["type": "tcp_link", "action": "rejected", "linkId": "none", "reason": reason, "tsMs": ts])
      emitStats()
    }
  }

  // MARK: talking

  /// User press. Refused without a room key, so the UI never shows "talking" to nobody.
  public func pttDown(roomId: UInt32, priority: Int64?, _ done: @escaping Done) {
    withNet(done) { [self] in press($0, roomId, priority, needKey: true) }
  }

  public func pttUp(roomId: UInt32, _ done: @escaping Done) {
    withNet(done) { [self] net in
      stopSynthetic(net, roomId)
      // The phone's own release must not end a console's talk (its press was refused).
      if console.holds(roomId) { return JsValue.err(Self.consoleTalking) }
      release(net, roomId)
      return JsValue.ok
    }
  }

  private func press(_ net: Net, _ room: UInt32, _ priority: Int64?, needKey: Bool) -> JsMap {
    if identity == nil { return JsValue.err("IDENTITY_NOT_SET") }
    var level: UInt8?
    if let p = priority {
      guard let v = UInt8(exactly: p), v <= FloorPriority.emergency else { return JsValue.err("INVALID_PRIORITY") }
      level = v
    }
    if needKey && !net.core.hasRoomKey(room) { return JsValue.err("NO_ROOM_KEY") }
    if console.holds(room) { return JsValue.err(Self.consoleTalking) }
    net.core.pttDown(roomId: room, priority: level)
    afterFloorStep(net, room)
    return JsValue.ok
  }

  private func release(_ net: Net, _ room: UInt32) {
    net.core.pttUp(roomId: room)
    afterFloorStep(net, room)
  }

  private func afterFloorStep(_ net: Net, _ room: UInt32) {
    net.ticks.reschedule()
    emitFloor(room)
    emitStats(force: true)
  }

  /// Channel this phone plays (ADR-038); nil plays every channel.
  public func getListenRoom() -> UInt32? { queue.sync { self.listenRoom } }

  public func setListenRoom(_ room: UInt32?, _ done: @escaping Done) {
    queue.post { [self] in
      listenRoom = room
      env.settings.setInt(Self.listenRoomKey, room.map(Int64.init))
      for state in net?.core.listRoomFloorStates() ?? [] where state.status == .RECEIVING {
        let r = state.config.roomId
        if isHeard(r) { audio?.startPlayback(roomId: r) } else { audio?.stopPlayback(roomId: r) }
      }
      done(JsValue.ok)
    }
  }

  private func isHeard(_ room: UInt32) -> Bool {
    ListenRoomFilter.isHeard(
      listenRoomId: listenRoom, roomId: room, listenRoomHasKey: listenRoom.map { net?.core.hasRoomKey($0) == true } ?? false)
  }

  /// One encoded mic packet, from the audio code on the engine queue. Sent only while talking.
  public func sendCapturedVoice(roomId: UInt32, packet: [UInt8]) {
    guard let net, audio?.isCapturing(roomId: roomId) == true else { return }
    if net.core.sendVoiceFrame(roomId: roomId, opusBytes: packet) {
      voiceTx.recordSend(nowMs: env.clock.nowMs(), skippedLate: 0)
      blackbox.sent(roomId, packet)
    }
  }

  /// A received burst has played out: the "over" beep, unless somebody talks again.
  public func onRxPlayedOut(roomId: UInt32) {
    if net?.core.getRoomFloorState(roomId)?.status == .IDLE { audio?.playCue(.RX_OVER) }
  }

  // Hands-free talk (ADR-047) works on the chosen channel, and only with a key for it.
  public func voxRoom() -> UInt32? { listenRoom.flatMap { net?.core.hasRoomKey($0) == true ? $0 : nil } }

  public func channelFree(roomId: UInt32) -> Bool { net?.core.getRoomFloorState(roomId)?.status == .IDLE }

  public func voxPress(roomId: UInt32) {
    if let net { _ = press(net, roomId, nil, needKey: true) }
  }

  public func voxRelease(roomId: UInt32) {
    if let net, !console.holds(roomId) { release(net, roomId) }
  }

  // MARK: web console (ADR-053)

  var consoleNetwork: (online: Bool, ip: String?) {
    (net != nil && machine.snapshot().state == .RUNNING, boundAddress)
  }

  /// The phone's own talk wins. Without a key nothing is answered, which the console reports as
  /// "stopped".
  public func pttDown(room: Int) {
    guard let net, let id = UInt32(exactly: room), net.core.hasRoomKey(id) else { return }
    if audio?.isCapturing(roomId: id) == true { return console.onLocal("busy", id, identity?.shortId) }
    net.core.pttDown(roomId: id, priority: nil)
    afterFloorStep(net, id)
  }

  public func pttUp(room: Int) {
    if let net, let id = UInt32(exactly: room) { release(net, id) }
  }

  public func sendVoiceFrame(room: Int, opus: [UInt8]) {
    if let net, let id = UInt32(exactly: room) { net.core.sendVoiceFrame(roomId: id, opusBytes: opus) }
  }

  // MARK: blackbox (ADR-045)

  public func setBlackboxEnabled(_ enabled: Bool, _ done: @escaping Done) {
    queue.post { [self] in
      blackbox.setEnabled(enabled)
      done(JsValue.ok)
    }
  }

  public func playBurst(_ id: String, _ done: @escaping Done) {
    guard let packets = blackbox.store.read(id), !packets.isEmpty else { return done(JsValue.err("NOT_FOUND")) }
    queue.post { [self] in
      done(audio?.playBurst(id, packets) == true ? JsValue.ok : JsValue.err("AUDIO_CODEC_UNAVAILABLE"))
    }
  }

  public func stopBurst() { queue.post { [self] in audio?.stopBurst() } }

  public func burstState() -> JsMap {
    queue.sync { self.audio?.burstState } ?? ["playingId": NSNull(), "positionMs": 0, "durationMs": 0]
  }

  /// nil deletes every recording.
  public func deleteBurst(_ id: String?, _ done: @escaping Done) {
    queue.post { [self] in
      guard let id else {
        audio?.stopBurst()
        return done(["ok": true, "deleted": blackbox.store.deleteAll()])
      }
      if audio?.isPlayingBurst(id) == true { audio?.stopBurst() }
      let ok = blackbox.store.delete(id)
      done(["ok": ok, "deleted": ok ? 1 : 0])
    }
  }

  public func voiceOptions() -> JsMap {
    queue.sync { self.audio?.voiceOptions } ?? VoiceOptions(env.settings).map(mlAvailable: false)
  }

  public func setVoiceOptions(noiseSuppression: Bool?, silenceTrim: Bool?, vox: Bool?, _ done: @escaping Done) {
    queue.post { [self] in
      audio?.setVoiceOptions {
        $0.noiseSuppression = noiseSuppression ?? $0.noiseSuppression
        $0.silenceTrim = silenceTrim ?? $0.silenceTrim
        $0.vox = vox ?? $0.vox
      }
      done(audio?.voiceOptions ?? VoiceOptions(env.settings).map(mlAvailable: false))
    }
  }

  public func feedbackOptions() -> JsMap {
    queue.sync { self.audio?.feedbackOptions } ?? PttFeedbackOptions(env.settings).map()
  }

  public func setFeedbackOptions(tones: Bool?, haptics: Bool?, overBeep: Bool?, _ done: @escaping Done) {
    queue.post { [self] in
      audio?.setFeedbackOptions {
        $0.tones = tones ?? $0.tones
        $0.haptics = haptics ?? $0.haptics
        $0.overBeep = overBeep ?? $0.overBeep
      }
      done(audio?.feedbackOptions ?? PttFeedbackOptions(env.settings).map())
    }
  }

  fileprivate func onSink(_ event: EngineSinkEvent) {
    guard let net else { return }
    switch event {
    case .peerChanged:
      if peersGate.shouldEmit(env.clock.nowMs()) {
        emitPeers()
      } else if !peersTrailing {
        // Still deliver the latest table when the window ends, or a link close right after
        // another change would never reach JS.
        peersTrailing = true
        let token = startToken
        _ = queue.after(Self.peersThrottleMs) { [weak self] in
          guard let self, self.startToken == token else { return }
          self.peersTrailing = false
          _ = self.peersGate.shouldEmit(self.env.clock.nowMs())
          self.emitPeers()
        }
      }
    case .startCapture(let room):
      if console.holds(room) {
        // The browser sends the audio; the phone's microphone stays off.
        console.onLocal("talking", room)
      } else {
        voiceTx.startNewBurst()
        audio?.stopBurst()
        audio?.startCapture(roomId: room)
        blackbox.begin(.TX, room, talker: identity?.shortId)
      }
      emitFloor(room)
    case .stopCapture(let room):
      console.onLocal("stopped", room)
      stopTalking(net, room)
      emitFloor(room)
    case .startPlayback(let room, let holder):
      // Every channel with a key is recorded, heard or not.
      blackbox.begin(.RX, room, talker: holder)
      if isHeard(room) { audio?.startPlayback(roomId: room) }
      emitFloor(room)
    case .stopPlayback(let room):
      audio?.stopPlayback(roomId: room)
      blackbox.end(.RX, room)
      emitFloor(room)
    case .busy(let room, let holder):
      console.onLocal("busy", room, holder)
      emitFloor(room, "busy")
    case .floorLost(let room, let winner):
      console.onLocal("lost", room, winner)
      stopTalking(net, room)
      emitFloor(room, "floor_lost")
    case .idle(let room):
      console.onLocal("stopped", room)
      stopTalking(net, room)
      blackbox.end(.RX, room)
      emitFloor(room, "idle")
      emitStats(force: true)
    case .voicePayload(let room, let holder, let seq, _, let bytes):
      blackbox.received(room, seq: seq, bytes)
      // Audio never crosses the JS bridge.
      if isHeard(room) { audio?.voicePayload(roomId: room, seq: seq, bytes: bytes) }
      console.onVoice(room, seq: seq, holder: holder, opus: bytes)
    case .stat: emitStats()
    }
  }

  private func stopTalking(_ net: Net, _ room: UInt32) {
    stopSynthetic(net, room)
    audio?.stopCapture(roomId: room)
    blackbox.end(.TX, room)
  }

  private func emitFloor(_ room: UInt32, _ kind: String = "state") {
    guard let state = net?.core.getRoomFloorState(room) else { return }
    if isHeard(room), cues.offer(roomId: room, status: state.status.rawValue, eventKind: kind, nowMs: env.clock.nowMs()) {
      // After the other events of this floor step (a preemption is StopCapture + FloorLost).
      queue.post { [weak self] in
        guard let self, let cue = self.cues.flush() else { return }
        self.audio?.playCue(cue)
      }
    }
    var m = BridgeMaps.floor(state)
    m["type"] = "floor"
    m["event"] = kind
    m["tsMs"] = env.wallMs()
    emit(m)
  }

  // MARK: developer tools (the module answers DEV_ONLY in release builds)

  /// Press after `delayMs` and release after `holdMs`, timed here because JS timers stop in the
  /// background. Answers as soon as it is scheduled.
  public func devPttDown(roomId: UInt32, priority: Int64?, delayMs: Int64, holdMs: Int64, _ done: @escaping Done) {
    let delay = min(max(delayMs, 0), Self.devTimedPttMaxMs)
    let hold = min(max(holdMs, 0), Self.devTimedPttMaxMs)
    withNet(done) { [self] net in
      if identity == nil { return JsValue.err("IDENTITY_NOT_SET") }
      if delay == 0 && hold == 0 { return press(net, roomId, priority, needKey: false) }
      let token = startToken
      _ = queue.after(delay) { [weak self] in
        guard let self, self.startToken == token, let net = self.net else { return }
        _ = self.press(net, roomId, priority, needKey: false)
        if hold == 0 { return }
        _ = self.queue.after(hold) { [weak self] in
          guard let self, self.startToken == token, let net = self.net else { return }
          self.stopSynthetic(net, roomId)
          self.release(net, roomId)
        }
      }
      return JsValue.ok
    }
  }

  /// Counter bytes instead of Opus every 20 ms while this phone holds the floor.
  public func devStartSyntheticVoice(roomId: UInt32, _ done: @escaping Done) {
    withNet(done) { [self] net in
      if identity == nil { return JsValue.err("IDENTITY_NOT_SET") }
      stopSynthetic(net, roomId)
      audio?.stopCapture(roomId: roomId)
      voiceTx.startNewBurst()
      syntheticTick(net, roomId, AbsoluteVoiceScheduler(startMs: env.clock.nowMs()), delayMs: 0)
      return JsValue.ok
    }
  }

  private func syntheticTick(_ net: Net, _ room: UInt32, _ schedule: AbsoluteVoiceScheduler, delayMs: Int64) {
    net.synthetic[room] = queue.after(delayMs) { [weak self, weak net] in
      guard let self, let net, self.net === net else { return }
      guard net.core.getRoomFloorState(room)?.status == .TALKING else {
        net.synthetic.removeValue(forKey: room)
        return
      }
      let now = self.env.clock.nowMs()
      let step = schedule.onTick(nowMs: now)
      let first = self.syntheticCounter
      self.syntheticCounter = first &+ 1
      net.core.sendVoiceFrame(roomId: room, opusBytes: (0..<Self.syntheticVoiceBytes).map { first &+ UInt8($0) })
      self.voiceTx.recordSend(nowMs: now, skippedLate: step.skippedLate)
      self.emitStats()
      self.syntheticTick(net, room, schedule, delayMs: step.nextDelayMs)
    }
  }

  private func stopSynthetic(_ net: Net, _ room: UInt32) {
    net.synthetic.removeValue(forKey: room)?.cancel()
  }

  public func devStopSyntheticVoice(roomId: UInt32, _ done: @escaping Done) {
    queue.post { [self] in
      if let net { stopSynthetic(net, roomId) }
      done(JsValue.ok)
    }
  }

  public func devResetVoiceRxStats(_ done: @escaping Done) {
    queue.post { [self] in
      net?.core.clearVoiceRxStats()
      voiceTx.clear()
      audio?.clearStats()
      emitStats(force: true)
      done(JsValue.ok)
    }
  }

  // MARK: helpers

  /// `finally` runs in every case, also when the engine is stopped (it scrubs keys).
  private func withNet(_ done: @escaping Done, finally: (() -> Void)? = nil, _ body: @escaping (Net) -> JsMap) {
    queue.post { [self] in
      defer { finally?() }
      guard let net, machine.snapshot().state == .RUNNING else {
        return done(JsValue.err(TcpLinkManager.reasonEngineNotRunning))
      }
      done(body(net))
    }
  }

  private static func map(_ r: LinkResult) -> JsMap {
    switch r {
    case .ok: return JsValue.ok
    case .err(let reason): return JsValue.err(reason)
    }
  }

  private static func hex(_ s: String, _ bytes: Int) -> [UInt8]? {
    guard s.utf8.count == bytes * 2 else { return nil }
    return ProtocolHelpers.hexToBytes(s)
  }
}
