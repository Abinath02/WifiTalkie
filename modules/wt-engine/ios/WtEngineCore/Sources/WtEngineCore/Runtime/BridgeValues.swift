// The shapes that cross the JS bridge (src/WtEngine.types.ts), kept out of the Expo module so they
// can be tested without it.
import Foundation

public enum JsValue {
  public static func orNull(_ v: Any?) -> Any { v ?? NSNull() }

  public static let ok: JsMap = ["ok": true]
  public static func err(_ reason: String) -> JsMap { ["ok": false, "reason": reason] }
}

/// Reads JS arguments. JS numbers arrive as Double (NSNumber on iOS); converting one that is out of
/// range or not finite would trap, so every conversion here is checked.
public struct JsArgs {
  private let map: JsMap
  public init(_ map: JsMap?) { self.map = map ?? [:] }

  public func string(_ key: String) -> String? { map[key] as? String }
  public func bool(_ key: String) -> Bool? { map[key] as? Bool }
  public func strings(_ key: String) -> [String] { (map[key] as? [Any])?.compactMap { $0 as? String } ?? [] }
  public func maps(_ key: String) -> [JsArgs] { (map[key] as? [Any])?.compactMap { ($0 as? JsMap).map(JsArgs.init) } ?? [] }

  public func int(_ key: String) -> Int64? {
    guard let v = map[key] else { return nil }
    if let i = v as? Int { return Int64(i) }
    if let i = v as? Int64 { return i }
    if let d = (v as? Double) ?? (v as? NSNumber)?.doubleValue { return Int64(exactly: d.rounded(.towardZero)) }
    return nil
  }

  public func room(_ key: String = "roomId") -> UInt32? { int(key).flatMap { UInt32(exactly: $0) } }

  /// Missing, null or undefined.
  public func isNull(_ key: String) -> Bool {
    guard let v = map[key] else { return true }
    if v is NSNull { return true }
    let m = Mirror(reflecting: v)
    return m.displayStyle == .optional && m.children.isEmpty
  }
}

enum BridgeMaps {
  static func peer(_ p: PeerEntry) -> JsMap {
    [
      "peerIdHex": p.peerIdHex, "shortIdHex": p.shortIdHex, "ip": p.ip, "udpPort": p.udpPort, "tcpPort": p.tcpPort,
      "authenticated": p.authenticated, "nsdPresent": p.nsdPresent, "linkOpen": p.linkOpen,
      "shortIdCollision": p.shortIdCollision, "lastSeenMs": p.lastSeenMs,
    ]
  }

  static func floor(_ f: FloorState) -> JsMap {
    [
      "roomId": Int64(f.config.roomId), "status": f.status.rawValue,
      "holderShortIdHex": JsValue.orNull(f.holder.map { ProtocolHelpers.bytesToHex($0.shortId) }),
      "priority": JsValue.orNull(f.holder.map { Int($0.priority) }),
    ]
  }

  static func voiceRx(_ v: VoiceRxSenderStatsSnapshot) -> JsMap {
    [
      "roomId": Int64(v.roomId), "senderShortIdHex": v.senderShortIdHex, "framesReceived": v.framesReceived,
      "seqGaps": v.seqGaps, "interArrivalMeanMs": v.interArrivalMeanMs, "interArrivalP95Ms": v.interArrivalP95Ms,
      "interArrivalMaxMs": v.interArrivalMaxMs,
    ]
  }

  static func voiceTx(_ v: VoiceTxStatsSnapshot) -> JsMap {
    [
      "framesSent": v.framesSent, "intervalMeanMs": v.intervalMeanMs, "intervalP95Ms": v.intervalP95Ms,
      "intervalMaxMs": v.intervalMaxMs, "lateCount": v.lateCount,
    ]
  }

  static func accounting(_ a: VoiceRxAccountingSnapshot) -> JsMap {
    ["framesReceived": a.framesReceived, "framesForwarded": a.framesForwarded, "dropsByReason": a.dropsByReason]
  }

  static func stats(_ s: EngineStatsSnapshot) -> JsMap {
    [
      "rxOk": s.rxOk, "rxDropped": s.rxDropped, "txVoicePackets": s.txVoicePackets, "txFloorPackets": s.txFloorPackets,
      "txDatagramsSent": s.txDatagramsSent, "txSendErrors": s.txSendErrors, "txNoKeyDrops": s.txNoKeyDrops,
      "addressMismatches": s.addressMismatches, "sessionRotations": s.sessionRotations, "peerCount": s.peerCount,
      "replayTableSize": s.replayTableSize, "subkeyCacheSize": s.subkeyCacheSize,
    ]
  }

  static func tcp(_ t: TcpStatsSnapshot) -> JsMap {
    [
      "activeLinks": t.activeLinks, "handshakeLinks": t.handshakeLinks, "establishedLinks": t.establishedLinks,
      "acceptedTotal": t.acceptedTotal, "outboundTotal": t.outboundTotal, "rejectedLinkCap": t.rejectedLinkCap,
      "rejectedHandshakeCap": t.rejectedHandshakeCap, "duplicateLinksClosed": t.duplicateLinksClosed,
      "closedFatal": t.closedFatal, "closedTimeout": t.closedTimeout, "framesAssembled": t.framesAssembled,
      "messagesSent": t.messagesSent, "messagesReceived": t.messagesReceived,
    ]
  }

  /// What `getNetSnapshot` answers while the engine is stopped.
  static func emptySnapshot() -> JsMap {
    [
      "running": false, "discoveryActive": false, "udpPort": 0, "tcpPort": 0, "boundAddress": NSNull(),
      "instanceName": NSNull(), "schedulerWakeups": 0, "peers": [JsMap](), "floors": [JsMap](),
      "voiceRxStats": [JsMap](),
      "voiceTxStats": voiceTx(
        VoiceTxStatsSnapshot(framesSent: 0, intervalMeanMs: 0, intervalP95Ms: 0, intervalMaxMs: 0, lateCount: 0)),
      "voiceRxAccounting": accounting(VoiceRxAccountingSnapshot(framesReceived: 0, framesForwarded: 0, dropsByReason: [:])),
      "audio": NSNull(),
      "stats": stats(
        EngineStatsSnapshot(
          rxOk: 0, rxDropped: [:], txVoicePackets: 0, txFloorPackets: 0, txDatagramsSent: 0, txSendErrors: 0,
          txNoKeyDrops: 0, addressMismatches: 0, sessionRotations: 0, peerCount: 0, replayTableSize: 0,
          subkeyCacheSize: 0)),
      "tcpStats": tcp(TcpStatsSnapshot()),
    ]
  }
}
