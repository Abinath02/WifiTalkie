// Same cases as BurstExportTest.kt (ADR-075), and the file on disk.
import XCTest

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

@testable import WtEngineCore

final class BurstExportTests: XCTestCase {
  private func pkt(_ i: Int, _ n: Int) -> [UInt8] {
    (0..<n).map { $0 == 0 ? 0x48 : UInt8(truncatingIfNeeded: i * 7 + $0) }
  }

  private func burst(_ packets: [(UInt32, [UInt8])]) -> [BurstPacket] {
    packets.map { BurstPacket(seq: $0.0, offsetMs: 0, payload: $0.1) }
  }

  private func write(_ parts: [ExportPart], _ read: (String) -> [BurstPacket]?) -> [UInt8]? {
    var out: [UInt8] = []
    return BurstExport.write(parts, read: read, to: { out += $0 }) ? out : nil
  }

  func testMatchesTheReferenceWriter() throws {
    let a = burst([(10, pkt(0, 40)), (11, pkt(1, 255)), (14, pkt(2, 300)), (15, [3])])
    let b = burst((0..<120).map { (UInt32($0), pkt($0, $0 < 45 ? 1400 : 20 + $0)) })
    let parts = [
      ExportPart(id: "a", label: "2026-12-26 14:05:12 Ravi, Ch 1"), ExportPart(id: "gone", label: "x"),
      ExportPart(id: "b", label: "2026-12-26 14:06:00 மாலா, Ch 2"),
    ]
    let file = try XCTUnwrap(write(parts) { ["a": a, "b": b][$0] })
    XCTAssertEqual(file.count, 72_076)
    let sha = SHA256.hash(data: file).map { String(format: "%02x", $0) }.joined()
    XCTAssertEqual(sha, "a0e161890d85be258b95f311f280e0f1b28362ca0b79bfb54286480338a3e4d3")
  }

  func testWritesNothingWithoutRecordings() {
    XCTAssertNil(write([ExportPart(id: "x", label: "x")]) { _ in nil })
    XCTAssertNil(write([ExportPart(id: "x", label: "x")]) { _ in [] })
    XCTAssertNil(write([]) { _ in burst([(0, pkt(0, 40))]) })
  }

  func testReadsTheLengthOfAPacket() {
    let cases: [([UInt8], Int)] = [
      ([0x48, 1], 960), ([0x18, 1], 2880), ([0x80, 1], 120), ([0x49, 1], 1920), ([0x4B, 3], 2880), ([0x4B], 0),
      ([0x1B, 63], 0), ([], 0),
    ]
    for (packet, want) in cases { XCTAssertEqual(BurstExport.samples(in: packet), want, "\(packet)") }
  }

  func testMakesAFileToShare() throws {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: tmp) }
    let recordings = BlackboxStore(dir: tmp.appendingPathComponent("bb"))
    recordings.begin(.RX, roomId: 1, talkerShortId: [UInt8](repeating: 1, count: 8), wallMs: 1000)
    recordings.packet(.RX, roomId: 1, seq: 0, wallMs: 1000, payload: pkt(0, 40))
    recordings.end(.RX, roomId: 1, wallMs: 1020)
    let id = try XCTUnwrap(recordings.list().first?.id)
    let files = FileImports(
      store: BlobStore(dir: tmp.appendingPathComponent("blobs")), shareDir: tmp.appendingPathComponent("share"))
    let url = try XCTUnwrap(files.shareRecordings([ExportPart(id: id, label: "a")], from: recordings, name: "R 14:05.ogg"))
    XCTAssertEqual(url.lastPathComponent, "R 14_05.ogg")
    XCTAssertEqual([UInt8](try Data(contentsOf: url)), write([ExportPart(id: id, label: "a")], recordings.read))
    XCTAssertNil(files.shareRecordings([ExportPart(id: "../x", label: "a")], from: recordings, name: "x.ogg"))
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path), "nothing is left of an earlier share")
  }
}
