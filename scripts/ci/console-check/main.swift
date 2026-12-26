// Compiled together with WtEngineCore and run inside the iPhone simulator by check.sh: does the
// console's HTTPS listener get its identity from an iOS keychain, also after the address changed?
// Do counters stay in the keychain? The console also takes and gives a file (check.sh, ADR-069).
// Usage: console-check port certificate.der
import Foundation

private final class Queue: EngineQueue {
  private final class Item: EngineTimer {
    let work: DispatchWorkItem
    init(_ work: DispatchWorkItem) { self.work = work }
    func cancel() { work.cancel() }
  }
  let raw = DispatchQueue(label: "check")
  func post(_ block: @escaping () -> Void) { raw.async(execute: block) }
  func after(_ delayMs: Int64, _ block: @escaping () -> Void) -> EngineTimer {
    let work = DispatchWorkItem(block: block)
    raw.asyncAfter(deadline: .now() + .milliseconds(Int(delayMs)), execute: work)
    return Item(work)
  }
  func sync<T>(_ block: () -> T) -> T { raw.sync(execute: block) }
}

private final class Random: EngineRandom {
  func bytes(_ n: Int) -> [UInt8] { (0..<n).map { _ in UInt8.random(in: .min ... .max) } }
}

private func fail(_ text: String) -> Never {
  print("error: \(text)")
  exit(1)
}

setvbuf(stdout, nil, _IOLBF, 0)
let port = Int(CommandLine.arguments[1])!
let now = Int64(Date().timeIntervalSince1970 * 1_000)
// The second certificate takes the place of the first, as after a change of Wi-Fi.
guard let first = try? SelfCert.make(ip: "10.0.0.1", nowMs: now), TlsIdentity.make(first) != nil else {
  fail("no identity from the keychain (status \(TlsIdentity.lastStatus))")
}
guard let cert = try? SelfCert.make(ip: "10.0.0.2", nowMs: now), let identity = TlsIdentity.make(cert) else {
  fail("no second identity (status \(TlsIdentity.lastStatus))")
}
try Data(cert.certDer).write(to: URL(fileURLWithPath: CommandLine.arguments[2]))

// Counters survive in the keychain: a new object, as after a restart, reads what the old one wrote.
private let counters = KeychainSettings(service: "wt.check")
if counters.int("a") != nil { fail("a counter out of nowhere") }
counters.setInt("a", 7)
counters.setInt("a", 65_535)
counters.setInt("b", 1)
counters.setInt("b", nil)
counters.flush()
private let again = KeychainSettings(service: "wt.check")
if again.int("a") != 65_535 || again.int("b") != nil { fail("the keychain lost a counter") }
if KeychainSettings(service: "wt.other").int("a") != nil { fail("services share their counters") }

private let queue = Queue()
private let blobs = BlobStore(
  dir: FileManager.default.temporaryDirectory.appendingPathComponent("console-check-\(UUID().uuidString)"))
private let server = ConsoleServer(
  queue: queue, random: Random(), nowMs: { now }, pin: "000000", guardian: LoginGuard(now: { 0 }),
  asset: { _ in Array("console over https".utf8) }, blobs: blobs,
  store: { bytes, done in done(blobs.putBytes(bytes)) },
  // In the app JS answers; here the check sees what JS would get.
  api: { request, answer in answer(200, request.body ?? "") }, voice: { $0.close(code: 1_001) })
private let listener = queue.raw.sync {
  NwConsoleListener(
    ip: "127.0.0.1", port: port, identity: identity, queue: queue.raw,
    onReady: { ok in
      if !ok { fail("the listener did not open") }
      print("listening")
    },
    onAccept: { server.accept($0, address: $1, secure: true) })
}
dispatchMain()
