// Swift twin of engine/core/net/FrameAssembler.kt: phase-aware TCP session frame assembler.
// Validates version, phase-allowed type and per-type length caps as soon as the 6-byte header
// is in, before buffering any body. Fail-closed and never traps.

public enum LinkPhase: Equatable, Sendable {
  case handshake
  case established
}

public enum FrameAssembleResult: Equatable, Sendable {
  case frames([[UInt8]])
  case fatal(SessionFrameErrorReason)
}

public enum SingleFrameStepResult: Equatable, Sendable {
  case ok(consumed: Int, frame: [UInt8]?)
  case fatal(SessionFrameErrorReason)
}

public final class FrameAssembler {
  public static let maxTcpLinks = 16
  public static let maxHandshakeLinks = 4
  public static let defaultHandshakeTimeoutMs: Int64 = 10_000

  public private(set) var phase: LinkPhase
  private var fatalReason: SessionFrameErrorReason?
  private var header = [UInt8](repeating: 0, count: SessionConstants.sessionFrameHeaderSize)
  private var headerPos = 0
  private var frame: [UInt8]?
  private var expected = 0
  public private(set) var peakAllocatedBodyBytes = 0

  public init(initialPhase: LinkPhase = .handshake) {
    phase = initialPhase
  }

  public var isFatal: Bool { fatalReason != nil }

  public var bufferedBytes: Int {
    if fatalReason != nil { return 0 }
    if let f = frame { return f.count }
    return headerPos
  }

  public func transitionToEstablished() {
    if fatalReason == nil { phase = .established }
  }

  public func push(_ bytes: [UInt8], offset: Int = 0, length: Int? = nil) -> FrameAssembleResult {
    if let r = fatalReason { return .fatal(r) }
    var out: [[UInt8]] = []
    var cursor = offset
    let end = clampEnd(bytes, offset, length)
    while cursor < end {
      switch step(bytes, &cursor, end) {
      case .fatal(let r): return .fatal(r)
      case .ok(_, let f?): out.append(f)
      case .ok(_, nil): break
      }
    }
    return .frames(out)
  }

  /// Stops right after one complete frame, so a caller can switch phase before the rest.
  public func pushSingleFrame(_ bytes: [UInt8], offset: Int = 0, length: Int? = nil) -> SingleFrameStepResult {
    if let r = fatalReason { return .fatal(r) }
    var cursor = offset
    let end = clampEnd(bytes, offset, length)
    while cursor < end {
      switch step(bytes, &cursor, end) {
      case .fatal(let r): return .fatal(r)
      case .ok(_, let f?): return .ok(consumed: cursor - offset, frame: f)
      case .ok(_, nil): break
      }
    }
    return .ok(consumed: max(0, cursor - offset), frame: nil)
  }

  private func clampEnd(_ bytes: [UInt8], _ offset: Int, _ length: Int?) -> Int {
    let len = length ?? (bytes.count - offset)
    if len <= 0 || offset < 0 || offset >= bytes.count { return offset }
    return min(bytes.count, offset + len)
  }

  /// Consumes bytes for the header or the current body; returns a frame once complete.
  private func step(_ bytes: [UInt8], _ cursor: inout Int, _ end: Int) -> SingleFrameStepResult {
    if frame == nil {
      let take = min(SessionConstants.sessionFrameHeaderSize - headerPos, end - cursor)
      header.replaceSubrange(headerPos..<(headerPos + take), with: bytes[cursor..<(cursor + take)])
      headerPos += take
      cursor += take
      if headerPos < SessionConstants.sessionFrameHeaderSize { return .ok(consumed: 0, frame: nil) }
      if let err = validate(header) {
        enterFatal(err)
        return .fatal(err)
      }
      let bodyLen = Int(readU32BE(header, 2))
      peakAllocatedBodyBytes = max(peakAllocatedBodyBytes, bodyLen)
      var buf = header
      buf.reserveCapacity(SessionConstants.sessionFrameHeaderSize + bodyLen)
      frame = buf
      expected = SessionConstants.sessionFrameHeaderSize + bodyLen
      headerPos = 0
      return .ok(consumed: 0, frame: nil)
    }
    let take = min(expected - frame!.count, end - cursor)
    frame!.append(contentsOf: bytes[cursor..<(cursor + take)])
    cursor += take
    if frame!.count == expected {
      let done = frame!
      frame = nil
      expected = 0
      return .ok(consumed: 0, frame: done)
    }
    return .ok(consumed: 0, frame: nil)
  }

  private func enterFatal(_ r: SessionFrameErrorReason) {
    fatalReason = r
    header.zeroize()
    headerPos = 0
    frame?.zeroize()
    frame = nil
    expected = 0
  }

  private func validate(_ h: [UInt8]) -> SessionFrameErrorReason? {
    let type = h[0]
    if h[1] != SessionConstants.sessionFrameVersion { return .BAD_VERSION }
    let allowed: Bool
    switch phase {
    case .handshake: allowed = type == SessionFrameType.hs1 || type == SessionFrameType.hs2 || type == SessionFrameType.hs3
    case .established: allowed = type == SessionFrameType.record
    }
    if !allowed { return .BAD_TYPE }
    let bodyLen = Int(readU32BE(h, 2))
    let range: ClosedRange<Int>
    switch type {
    case SessionFrameType.hs1: range = SessionConstants.hs1BodySize...SessionConstants.hs1BodySize
    case SessionFrameType.hs2:
      range = (SessionConstants.hs2FixedOverhead + SessionConstants.certMinWireSize)...(SessionConstants.hs2FixedOverhead + SessionConstants.certMaxWireSize)
    case SessionFrameType.hs3:
      range = (SessionConstants.hs3FixedOverhead + SessionConstants.certMinWireSize)...(SessionConstants.hs3FixedOverhead + SessionConstants.certMaxWireSize)
    default: range = SessionConstants.recordBodyMin...SessionConstants.recordBodyMax
    }
    if bodyLen > range.upperBound { return .FRAME_TOO_LARGE }
    if bodyLen < range.lowerBound { return .BAD_LENGTH }
    return nil
  }
}
