// Swift twin of engine/core/console/ConsoleVoice.kt (ADR-053): voice between console browsers
// and a phone serving the console, same wire format as hub/src/http/voiceSocket.ts.
//   Browser -> phone: {"t":"listen","room":n} | {"t":"ptt","room":n,"down":b} | 0x01 room opus
//   Phone -> browser: {"t":"floor","ev":...,"room":n,"who"?:name} | 0x02 room seq:u32 holder:8 opus
// One talker per channel (console or the phone's own PTT). Runs on the engine queue.
import Foundation

public protocol ConsoleVoiceEngine: AnyObject {
  /// Asks for the floor as the console; the answer comes back through `onLocal`.
  func pttDown(room: Int)
  func pttUp(room: Int)
  func sendVoiceFrame(room: Int, opus: [UInt8])
}

public protocol ConsoleVoiceClient: AnyObject {
  var isOpen: Bool { get }
  var buffered: Int { get }
  func sendText(_ text: String)
  func sendBinary(_ data: [UInt8])
  func close(code: Int)
}

public final class ConsoleVoice {
  public static let msgTxVoice: UInt8 = 0x01
  public static let msgRxVoice: UInt8 = 0x02
  public static let talkIdleReleaseMs: Int64 = 2_000
  /// Skip voice to a client this far behind (~3 s of audio).
  public static let maxClientBacklog = 32 * 1024

  private final class Talk {
    let client: ConsoleVoiceClient
    var lastFrameMs: Int64
    var pending: Bool
    init(_ c: ConsoleVoiceClient, _ t: Int64, _ p: Bool) {
      client = c
      lastFrameMs = t
      pending = p
    }
  }

  private let engine: ConsoleVoiceEngine
  private let nameOf: (String) -> String
  private let nowMs: () -> Int64
  private var clients: [(client: ConsoleVoiceClient, listenRoom: Int)] = []
  private var talks: [Int: Talk] = [:]

  public init(engine: ConsoleVoiceEngine, nameOf: @escaping (String) -> String, nowMs: @escaping () -> Int64) {
    self.engine = engine
    self.nameOf = nameOf
    self.nowMs = nowMs
  }

  /// Rooms the console is talking on (the engine must not open the mic for these).
  public func consoleRooms() -> Set<Int> { Set(talks.keys) }
  public func hasClients() -> Bool { !clients.isEmpty }

  private func index(_ c: ConsoleVoiceClient) -> Int? { clients.firstIndex { $0.client === c } }

  public func attach(_ client: ConsoleVoiceClient) {
    if index(client) == nil { clients.append((client, 0)) }
  }

  public func detach(_ client: ConsoleVoiceClient) {
    guard let i = index(client) else { return }
    clients.remove(at: i)
    for (room, t) in talks where t.client === client { release(room) }
  }

  public func close() {
    for room in Array(talks.keys) { release(room) }
    for c in clients { c.client.close(code: 1001) }
    clients.removeAll()
  }

  public func onText(_ client: ConsoleVoiceClient, _ text: String) {
    guard let i = index(client) else { return }
    guard let t = Self.match(#""t"\s*:\s*"(\w+)""#, text),
      let roomStr = Self.match(#""room"\s*:\s*(-?\d+)"#, text), let room = Int(roomStr), (0...255).contains(room)
    else { return }
    if t == "listen" {
      clients[i].listenRoom = room
      return
    }
    if t != "ptt" || room == 0 { return }
    switch Self.match(#""down"\s*:\s*(true|false)"#, text) {
    case "true":
      if let current = talks[room] {
        if current.client !== client { tell(client, floorMsg("busy", room, "another console")) }
        return
      }
      talks[room] = Talk(client, nowMs(), true)
      // The engine answers synchronously (talking / busy). Silence means no key for the channel.
      engine.pttDown(room: room)
      if talks[room]?.pending == true {
        talks.removeValue(forKey: room)
        tell(client, floorMsg("stopped", room, nil))
      }
    case "false":
      if talks[room]?.client === client { release(room) }
    default:
      break
    }
  }

  public func onBinary(_ client: ConsoleVoiceClient, _ data: [UInt8]) {
    if data.count < 3 || data[0] != Self.msgTxVoice { return }
    let room = Int(data[1])
    guard let talk = talks[room], talk.client === client, !talk.pending else { return }
    talk.lastFrameMs = nowMs()
    engine.sendVoiceFrame(room: room, opus: Array(data[2...]))
  }

  /// The engine's floor answer for a room: talking, busy, lost or stopped.
  public func onLocal(type: String, room: Int, whoShortIdHex: String?) {
    guard let talk = talks[room] else { return }
    if type == "talking" {
      talk.pending = false
      talk.lastFrameMs = nowMs()
      tell(talk.client, floorMsg("talking", room, nil))
      return
    }
    talks.removeValue(forKey: room)
    let who = whoShortIdHex.map(nameOf)
    switch type {
    case "busy": tell(talk.client, floorMsg("busy", room, who))
    case "lost": tell(talk.client, floorMsg("lost", room, who))
    default: tell(talk.client, floorMsg("stopped", room, nil))
    }
  }

  /// A teammate's frame the engine accepted for `room`.
  public func onVoice(room: Int, seq: UInt32, holderShortId: [UInt8], opus: [UInt8]) {
    if clients.isEmpty { return }
    var msg = [UInt8](repeating: 0, count: 14 + opus.count)
    msg[0] = Self.msgRxVoice
    msg[1] = UInt8(truncatingIfNeeded: room)
    writeU32BE(&msg, 2, seq)
    let n = min(8, holderShortId.count)
    msg.replaceSubrange(6..<(6 + n), with: holderShortId.prefix(n))
    msg.replaceSubrange(14..<msg.count, with: opus)
    for c in clients where c.listenRoom == room && c.client.isOpen && c.client.buffered < Self.maxClientBacklog {
      c.client.sendBinary(msg)
    }
  }

  /// Releases a talker whose frames stopped (frozen tab, dropped Wi-Fi). Call every ~250 ms.
  public func tick() {
    let now = nowMs()
    for (room, t) in talks where !t.pending && now - t.lastFrameMs > Self.talkIdleReleaseMs { release(room) }
  }

  private func release(_ room: Int) {
    let t = talks.removeValue(forKey: room)
    engine.pttUp(room: room)
    if let t { tell(t.client, floorMsg("stopped", room, nil)) }
  }

  private func tell(_ c: ConsoleVoiceClient, _ msg: String) {
    if c.isOpen { c.sendText(msg) }
  }

  private func floorMsg(_ ev: String, _ room: Int, _ who: String?) -> String {
    "{\"t\":\"floor\",\"ev\":\"\(ev)\",\"room\":\(room)" + (who.map { ",\"who\":\(jsonString($0))" } ?? "") + "}"
  }

  private static func match(_ pattern: String, _ text: String) -> String? {
    guard let re = try? NSRegularExpression(pattern: pattern),
      let m = re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
      let r = Range(m.range(at: 1), in: text)
    else { return nil }
    return String(text[r])
  }
}

/// A JSON string literal (quotes, backslashes and control characters escaped).
public func jsonString(_ s: String) -> String {
  var out = "\""
  for u in s.unicodeScalars {
    switch u {
    case "\"": out += "\\\""
    case "\\": out += "\\\\"
    case "\n": out += "\\n"
    case "\r": out += "\\r"
    case "\t": out += "\\t"
    default:
      if u.value < 0x20 || u.value == 0x2028 || u.value == 0x2029 {
        out += String(format: "\\u%04x", u.value)
      } else {
        out.unicodeScalars.append(u)
      }
    }
  }
  return out + "\""
}
