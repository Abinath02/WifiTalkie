// Swift twin of engine/core/session/SessionFrameTypes.kt and SessionFrames.kt.

public enum SessionConstants {
  public static let sessionFrameVersion: UInt8 = 1
  public static let sessionFrameHeaderSize = 6 // type u8 + version u8 + length u32 BE
  public static let handshakeProtocolVersion: UInt8 = 1

  public static let hs1BodySize = 97
  public static let hs2FixedPrefixSize = 66
  public static let hs2FixedOverhead = 130
  public static let hs3FixedPrefixSize = 2
  public static let hs3FixedOverhead = 66
  public static let certMinWireSize = 172
  public static let certMaxWireSize = 203

  public static let recordFlagFinal: UInt8 = 0
  public static let recordFlagMore: UInt8 = 1
  public static let recordFlagSize = 1
  public static let maxRecordChunk = 16_384
  public static let recordTagSize = 16
  public static let recordBodyMin = recordFlagSize + recordTagSize // 17
  public static let recordBodyMax = recordFlagSize + maxRecordChunk + recordTagSize // 16,401
  public static let recordFrameMin = sessionFrameHeaderSize + recordBodyMin
  public static let recordFrameMax = sessionFrameHeaderSize + recordBodyMax

  public static let maxSessionMessageSize = 65_536
  public static let recordCounterLimit: UInt32 = 0xFFFF_FFF0
}

public enum SessionFrameType {
  public static let hs1: UInt8 = 16
  public static let hs2: UInt8 = 17
  public static let hs3: UInt8 = 18
  public static let record: UInt8 = 19
}

public enum SessionFrameErrorReason: String, Error, Equatable, Sendable {
  case BAD_LENGTH
  case FRAME_TOO_LARGE
  case BAD_VERSION
  case BAD_TYPE
  case TRAILING_BYTES
  case BAD_CERT_LEN
}

public struct RecordFrameBody: Equatable, Sendable {
  public let header: [UInt8]
  public let ciphertextWithTag: [UInt8]
}

public enum DecodedSessionFrame: Equatable, Sendable {
  case hs1(rawBody: [UInt8])
  case hs2(rawBody: [UInt8])
  case hs3(rawBody: [UInt8])
  case record(RecordFrameBody)
}

public enum SessionFrames {
  public static func buildSessionHeader(type: UInt8, bodyLen: Int) -> [UInt8] {
    precondition(bodyLen >= 0, "bodyLen must be non-negative")
    var h = [UInt8](repeating: 0, count: SessionConstants.sessionFrameHeaderSize)
    h[0] = type
    h[1] = SessionConstants.sessionFrameVersion
    writeU32BE(&h, 2, UInt32(bodyLen))
    return h
  }

  public static func encodeRecordFrame(_ ciphertextWithTag: [UInt8]) -> [UInt8] {
    precondition(
      (SessionConstants.recordBodyMin...SessionConstants.recordBodyMax).contains(ciphertextWithTag.count),
      "RECORD body length out of range")
    return buildSessionHeader(type: SessionFrameType.record, bodyLen: ciphertextWithTag.count) + ciphertextWithTag
  }

  /// Decodes a full session wire frame (HS1..HS3, RECORD) in the same check order and
  /// with the same reasons as src/core/session/frames.ts. Never traps.
  public static func decodeSessionFrame(_ bytes: [UInt8]) -> Result<DecodedSessionFrame, SessionFrameErrorReason> {
    let hsz = SessionConstants.sessionFrameHeaderSize
    if bytes.count < hsz { return .failure(.BAD_LENGTH) }
    let type = bytes[0]
    let version = bytes[1]
    let bodyLen = readU32BE(bytes, 2)
    if version != SessionConstants.sessionFrameVersion { return .failure(.BAD_VERSION) }
    if type != SessionFrameType.hs1 && type != SessionFrameType.hs2 && type != SessionFrameType.hs3
      && type != SessionFrameType.record
    {
      return .failure(.BAD_TYPE)
    }
    if bodyLen > UInt32(SessionConstants.recordBodyMax) { return .failure(.FRAME_TOO_LARGE) }
    let expected = hsz + Int(bodyLen)
    if bytes.count < expected { return .failure(.BAD_LENGTH) }
    if bytes.count > expected { return .failure(.TRAILING_BYTES) }

    let header = Array(bytes[0..<hsz])
    let body = Array(bytes[hsz...])
    switch type {
    case SessionFrameType.hs1: return decodeHs1(body)
    case SessionFrameType.hs2: return decodeHs2(body)
    case SessionFrameType.hs3: return decodeHs3(body)
    default: return decodeRecord(body, header)
    }
  }

  private static func decodeHs1(_ body: [UInt8]) -> Result<DecodedSessionFrame, SessionFrameErrorReason> {
    if body.count < SessionConstants.hs1BodySize { return .failure(.BAD_LENGTH) }
    if body.count > SessionConstants.hs1BodySize { return .failure(.TRAILING_BYTES) }
    if body[0] != SessionConstants.handshakeProtocolVersion { return .failure(.BAD_VERSION) }
    return .success(.hs1(rawBody: body))
  }

  private static func decodeCertFramed(
    _ body: [UInt8], overhead: Int, certLenOffset: Int
  ) -> SessionFrameErrorReason? {
    if body.count < overhead + SessionConstants.certMinWireSize { return .BAD_LENGTH }
    if body.count > overhead + SessionConstants.certMaxWireSize { return .FRAME_TOO_LARGE }
    let certLen = Int(readU16BE(body, certLenOffset))
    if certLen < SessionConstants.certMinWireSize || certLen > SessionConstants.certMaxWireSize {
      return .BAD_CERT_LEN
    }
    if body.count < overhead + certLen { return .BAD_LENGTH }
    if body.count > overhead + certLen { return .TRAILING_BYTES }
    return nil
  }

  private static func decodeHs2(_ body: [UInt8]) -> Result<DecodedSessionFrame, SessionFrameErrorReason> {
    if let e = decodeCertFramed(body, overhead: SessionConstants.hs2FixedOverhead, certLenOffset: 64) {
      return .failure(e)
    }
    return .success(.hs2(rawBody: body))
  }

  private static func decodeHs3(_ body: [UInt8]) -> Result<DecodedSessionFrame, SessionFrameErrorReason> {
    if let e = decodeCertFramed(body, overhead: SessionConstants.hs3FixedOverhead, certLenOffset: 0) {
      return .failure(e)
    }
    return .success(.hs3(rawBody: body))
  }

  private static func decodeRecord(_ body: [UInt8], _ header: [UInt8]) -> Result<DecodedSessionFrame, SessionFrameErrorReason> {
    if body.count < SessionConstants.recordBodyMin { return .failure(.BAD_LENGTH) }
    if body.count > SessionConstants.recordBodyMax { return .failure(.FRAME_TOO_LARGE) }
    return .success(.record(RecordFrameBody(header: header, ciphertextWithTag: body)))
  }
}
