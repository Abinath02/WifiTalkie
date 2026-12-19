// Loads the shared cross-platform vectors from spec/vectors (relative to this file).
import Foundation
import XCTest

@testable import WtEngineCore

enum Vectors {
  static let dir: URL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent() // WtEngineCoreTests
    .deletingLastPathComponent() // Tests
    .deletingLastPathComponent() // WtEngineCore
    .deletingLastPathComponent() // ios
    .deletingLastPathComponent() // wt-engine
    .deletingLastPathComponent() // modules
    .deletingLastPathComponent() // repo root
    .appendingPathComponent("spec")
    .appendingPathComponent("vectors")

  static func load(_ name: String) throws -> [String: Any] {
    let data = try Data(contentsOf: dir.appendingPathComponent(name))
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
}

func hex(_ s: Any?) -> [UInt8] {
  guard let str = s as? String, let b = ProtocolHelpers.hexToBytes(str) else {
    XCTFail("bad hex: \(String(describing: s))")
    return []
  }
  return b
}

func toHex(_ b: [UInt8]) -> String { ProtocolHelpers.bytesToHex(b) }

extension Dictionary where Key == String, Value == Any {
  func obj(_ k: String) -> [String: Any] { self[k] as? [String: Any] ?? [:] }
  func arr(_ k: String) -> [[String: Any]] { self[k] as? [[String: Any]] ?? [] }
  func int(_ k: String) -> Int { (self[k] as? NSNumber)?.intValue ?? Int.min }
  func i64(_ k: String) -> Int64 { (self[k] as? NSNumber)?.int64Value ?? Int64.min }
  func u32(_ k: String) -> UInt32 { UInt32(truncatingIfNeeded: (self[k] as? NSNumber)?.int64Value ?? -1) }
  func u16(_ k: String) -> UInt16 { UInt16(truncatingIfNeeded: (self[k] as? NSNumber)?.int64Value ?? -1) }
  func u8(_ k: String) -> UInt8 { UInt8(truncatingIfNeeded: (self[k] as? NSNumber)?.int64Value ?? -1) }
  func str(_ k: String) -> String { self[k] as? String ?? "" }
  func isNull(_ k: String) -> Bool { self[k] == nil || self[k] is NSNull }
}
