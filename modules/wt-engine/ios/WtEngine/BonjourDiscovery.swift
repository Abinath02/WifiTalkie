// Bonjour through the dnssd C API. NWBrowser shows services but not their addresses, and voice
// needs the IPv4 address before any connection exists; NetService would need a run loop.
//
// The app must list _wifitalkie._tcp in NSBonjourServices and have NSLocalNetworkUsageDescription,
// or iOS refuses with a policy error (app.json, ios-js slice).
import Foundation
import dnssd

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

final class BonjourDiscovery: DiscoveryTransport {
  private static let maxServices = 64
  private static let restartMs = 2_000
  /// kDNSServiceErr_PolicyDenied: the user refused Local Network access, or Info.plist lacks it.
  private static let policyDenied: DNSServiceErrorType = -65_570

  private final class Service {
    var resolve: DNSServiceRef?
    var address: DNSServiceRef?
    var txt: [UInt8] = []
  }

  /// What a C callback gets as its context. Kept alive by `contexts` as long as its DNSServiceRef
  /// exists; both are used only on `queue`, so no callback can come after the ref is gone.
  private final class Context {
    unowned let owner: BonjourDiscovery
    let name: String
    init(_ owner: BonjourDiscovery, _ name: String) {
      self.owner = owner
      self.name = name
    }
    var pointer: UnsafeMutableRawPointer { Unmanaged.passUnretained(self).toOpaque() }
    static func from(_ p: UnsafeMutableRawPointer?) -> Context? {
      p.map { Unmanaged<Context>.fromOpaque($0).takeUnretainedValue() }
    }
  }

  private let queue: DispatchQueue
  private var request: (name: String, port: Int, txt: [UInt8])?
  private var onEvent: ((DiscoveryTransportEvent) -> Void)?
  private var register: DNSServiceRef?
  private var browse: DNSServiceRef?
  private var services: [String: Service] = [:]
  private var tracker = BrowseTracker()
  private var contexts: [Context] = []
  private var restarting = false

  init(_ queue: DispatchQueue) { self.queue = queue }

  deinit { closeAll() }

  var isActive: Bool { onEvent != nil }

  func start(
    instanceName: String, port: Int, txt: [UInt8], onEvent: @escaping (DiscoveryTransportEvent) -> Void
  ) -> Bool {
    stop()
    request = (instanceName, port, txt)
    self.onEvent = onEvent
    if openAll() { return true }
    stop()
    return false
  }

  func stop() {
    onEvent = nil
    request = nil
    closeAll()
  }

  private func openAll() -> Bool {
    guard let r = request else { return false }
    let context = Context(self, r.name)
    contexts = [context]
    let registered = r.txt.withUnsafeBytes { txt in
      DNSServiceRegister(
        &register, 0, 0, r.name, DiscoveryCodec.serviceType, nil, nil,
        UInt16(truncatingIfNeeded: r.port).bigEndian, UInt16(txt.count), txt.baseAddress, onRegister,
        context.pointer)
    }
    guard registered == 0, attach(register) else { return false }
    let browsed = DNSServiceBrowse(&browse, 0, 0, DiscoveryCodec.serviceType, nil, onBrowse, context.pointer)
    return browsed == 0 && attach(browse)
  }

  private func attach(_ ref: DNSServiceRef?) -> Bool {
    guard let ref else { return false }
    return DNSServiceSetDispatchQueue(ref, queue) == 0
  }

  private func closeAll() {
    for name in Array(services.keys) { drop(name) }
    if let r = browse { DNSServiceRefDeallocate(r) }
    if let r = register { DNSServiceRefDeallocate(r) }
    browse = nil
    register = nil
    contexts = []
    tracker.clear()
  }

  /// The system's Bonjour service went away (it does that to suspended apps): start over.
  private func broken(_ code: DNSServiceErrorType) {
    if code == Self.policyDenied {
      onEvent?(.error(code: "LOCAL_NETWORK_DENIED", message: "Local Network access is off for this app"))
    }
    if restarting { return }
    restarting = true
    // Not from inside the callback of a ref that is about to be freed.
    queue.async { [weak self] in
      guard let self else { return }
      let lost = Array(self.services.keys)
      self.closeAll()
      for name in lost { self.onEvent?(.lost(name: name)) }
      self.queue.asyncAfter(deadline: .now() + .milliseconds(Self.restartMs)) { [weak self] in
        guard let self else { return }
        self.restarting = false
        if self.isActive && self.register == nil && !self.openAll() { self.broken(0) }
      }
    }
  }

  private func registered(_ code: DNSServiceErrorType, _ name: String) {
    if code != 0 { return broken(code) }
    onEvent?(.registered(name: name))
  }

  private func browsed(_ code: DNSServiceErrorType, _ add: Bool, _ interface: UInt32, _ name: String, _ domain: String) {
    if code != 0 { return broken(code) }
    if add {
      tracker.added(name, interface: interface)
      resolve(name, interface, domain)
    } else if tracker.removed(name, interface: interface) {
      drop(name)
      onEvent?(.lost(name: name))
    }
  }

  private func drop(_ name: String) {
    guard let s = services.removeValue(forKey: name) else { return }
    if let r = s.resolve { DNSServiceRefDeallocate(r) }
    if let r = s.address { DNSServiceRefDeallocate(r) }
    contexts.removeAll { $0.name == name && $0 !== contexts.first }
  }

  private func resolve(_ name: String, _ interface: UInt32, _ domain: String) {
    if services[name] != nil || services.count >= Self.maxServices { return }
    let context = Context(self, name)
    let service = Service()
    let code = DNSServiceResolve(
      &service.resolve, 0, interface, name, DiscoveryCodec.serviceType, domain, onResolve, context.pointer)
    guard code == 0, attach(service.resolve) else {
      if let r = service.resolve { DNSServiceRefDeallocate(r) }
      return
    }
    contexts.append(context)
    services[name] = service
  }

  private func resolved(_ context: Context, _ code: DNSServiceErrorType, _ interface: UInt32, _ host: String, _ txt: [UInt8]) {
    guard code == 0, let service = services[context.name] else { return }
    service.txt = txt
    if service.address != nil { return }
    // Stays open until the service is lost, so a teammate's new address arrives too.
    let query = DNSServiceGetAddrInfo(
      &service.address, 0, interface, DNSServiceProtocol(kDNSServiceProtocol_IPv4), host, onAddress, context.pointer)
    if query != 0 || !attach(service.address) {
      if let r = service.address { DNSServiceRefDeallocate(r) }
      service.address = nil
    }
  }

  private func addressed(_ context: Context, _ code: DNSServiceErrorType, _ add: Bool, _ ip: String?) {
    guard code == 0, add, let ip, !ip.hasPrefix("169.254."), let service = services[context.name] else { return }
    onEvent?(.found(name: context.name, ip: ip, txt: service.txt))
  }

  // C callbacks cannot capture anything: the context pointer leads back to this object.

  private let onRegister: DNSServiceRegisterReply = { _, _, code, name, _, _, context in
    guard let c = Context.from(context) else { return }
    c.owner.registered(code, name.map { String(cString: $0) } ?? c.name)
  }

  private let onBrowse: DNSServiceBrowseReply = { _, flags, interface, code, name, _, domain, context in
    guard let c = Context.from(context) else { return }
    let add = flags & DNSServiceFlags(kDNSServiceFlagsAdd) != 0
    c.owner.browsed(
      code, add, interface, name.map { String(cString: $0) } ?? "", domain.map { String(cString: $0) } ?? "local.")
  }

  private let onResolve: DNSServiceResolveReply = { _, _, interface, code, _, host, _, length, txt, context in
    guard let c = Context.from(context) else { return }
    let bytes = txt.map { Array(UnsafeBufferPointer(start: $0, count: Int(length))) } ?? []
    c.owner.resolved(c, code, interface, host.map { String(cString: $0) } ?? "", bytes)
  }

  private let onAddress: DNSServiceGetAddrInfoReply = { _, flags, _, code, _, address, _, context in
    guard let c = Context.from(context) else { return }
    c.owner.addressed(c, code, flags & DNSServiceFlags(kDNSServiceFlagsAdd) != 0, address.flatMap { ipv4Text($0) })
  }
}
