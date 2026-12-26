// Files, maps, recordings and the console's certificate, without the engine.
import Foundation
import XCTest

@testable import WtEngineCore

final class FilesTests: XCTestCase {
  private var tmp: URL!

  override func setUp() {
    tmp = FileManager.default.temporaryDirectory.appendingPathComponent("wt files \(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
  }

  override func tearDown() { try? FileManager.default.removeItem(at: tmp) }

  private func write(_ name: String, _ bytes: [UInt8]) -> URL {
    let u = tmp.appendingPathComponent(name)
    XCTAssertNoThrow(try Data(bytes).write(to: u))
    return u
  }

  private func reason(_ m: JsMap) -> String { m["ok"] as? Bool == true ? "ok" : m.str("reason") }

  func testImportStatAndShare() throws {
    let files = FileImports(
      store: BlobStore(dir: tmp.appendingPathComponent("blobs")), shareDir: tmp.appendingPathComponent("share"))
    let src = write("report 1.bin", [1, 2, 3])
    let r = files.importFile(uri: src.absoluteString)
    XCTAssertEqual(reason(r), "ok")
    XCTAssertEqual(r.str("name"), "report 1.bin")
    XCTAssertEqual(r.int("size"), 3)
    let hash = r.str("hash")
    let st = files.stat(hash)
    XCTAssertEqual(st.str("state"), "complete")
    XCTAssertEqual(URL(string: st.str("uri")).flatMap { try? Data(contentsOf: $0) }, Data([1, 2, 3]))
    XCTAssertTrue(files.stat("nope").isNull("uri"))

    XCTAssertEqual(reason(files.importFile(uri: "https://example.com/x")), "INVALID_PARAMS")
    XCTAssertEqual(reason(files.importFile(uri: "")), "INVALID_PARAMS")
    XCTAssertEqual(reason(files.importFile(uri: tmp.appendingPathComponent("gone").absoluteString)), "OPEN_FAILED")
    XCTAssertEqual(reason(files.importFile(uri: tmp.absoluteString)), "OPEN_FAILED")
    XCTAssertEqual(reason(files.importFile(uri: write("empty", []).absoluteString)), "TOO_LARGE_OR_EMPTY")
    let big = write("big", [UInt8](repeating: 0, count: Int(BlobStore.maxBytesDefault) + 1))
    XCTAssertEqual(reason(files.importFile(uri: big.absoluteString)), "TOO_LARGE")

    let copy = try XCTUnwrap(files.shareCopy(hash: hash, name: "../../etc/pass:wd"))
    XCTAssertTrue(copy.path.hasPrefix(tmp.appendingPathComponent("share").path))
    XCTAssertFalse(copy.path.contains("../"))
    XCTAssertEqual(try Data(contentsOf: copy), Data([1, 2, 3]))
    let next = try XCTUnwrap(files.shareCopy(hash: hash, name: "b.pdf"))
    XCTAssertFalse(FileManager.default.fileExists(atPath: copy.path), "the earlier copy is gone")
    XCTAssertEqual(next.lastPathComponent, "b.pdf")
    XCTAssertNil(files.shareCopy(hash: String(repeating: "0", count: 64), name: "x"))
  }

  func testListRemoveAndClear() throws {
    let dir = tmp.appendingPathComponent("blobs")
    let share = tmp.appendingPathComponent("share")
    let store = BlobStore(dir: dir)
    let files = FileImports(store: store, shareDir: share)
    let hash = try XCTUnwrap(store.putBytes([1, 2, 3])).hash
    let part = String(repeating: "ab", count: 32)
    XCTAssertTrue(store.begin(part, size: 9))
    try Data([1]).write(to: dir.appendingPathComponent("notes.txt"))
    let old = Date(timeIntervalSince1970: 1_000)
    try FileManager.default.setAttributes(
      [.modificationDate: old], ofItemAtPath: dir.appendingPathComponent(hash).path)

    let items = store.list().sorted { $0.size < $1.size }
    XCTAssertEqual(items.map(\.hash), [hash, part])
    XCTAssertEqual(items.map(\.size), [3, 9])
    XCTAssertEqual(items.map(\.complete), [true, false])
    XCTAssertEqual(items[0].atMs, 1_000_000)
    XCTAssertEqual(files.list().count, 2)
    // Sent again: new again.
    _ = store.putBytes([1, 2, 3])
    XCTAssertGreaterThan(try XCTUnwrap(store.list().first { $0.complete }).atMs, 1_000_000)

    XCTAssertTrue(store.remove(part))
    XCTAssertFalse(store.remove(part))
    XCTAssertFalse(store.remove("notes.txt"))
    XCTAssertFalse(store.remove("../blobs/notes.txt"))
    XCTAssertNotNil(files.shareCopy(hash: hash, name: "a"))
    XCTAssertEqual(files.clear(), 1)
    XCTAssertEqual(store.list(), [])
    XCTAssertEqual(store.stat(hash).state, "missing")
    XCTAssertFalse(FileManager.default.fileExists(atPath: share.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: dir.appendingPathComponent("notes.txt").path))
  }

  func testSafeNames() {
    XCTAssertEqual(FileImports.safeName("a/b\\c:d\u{1}"), "a_b_c_d_")
    for n in ["", "  ", ".", "..", "..."] { XCTAssertEqual(FileImports.safeName(n), "file", n) }
    XCTAssertEqual(FileImports.safeName("படம்.jpg"), "படம்.jpg")
    XCTAssertEqual(FileImports.safeName(String(repeating: "x", count: 300)).count, 80)
  }

  private func pmtiles() -> [UInt8] {
    var h = [UInt8](repeating: 0, count: 200)
    h.replaceSubrange(0..<8, with: Array("PMTiles".utf8) + [3])
    h[99] = 1
    h[101] = 14
    return h
  }

  func testMapImportListDelete() throws {
    let dir = tmp.appendingPathComponent("maps")
    let maps = MapFiles(
      dir: dir, maxBytes: 1_000, readMbtiles: { _ in ["format": "png", "minzoom": "2", "maxzoom": "9"] },
      wallMs: { 1_700_000_000_000 })
    XCTAssertTrue(maps.list().isEmpty)
    let a = maps.importFile(uri: write("Gate_B  (நகரம்) v2.pmtiles", pmtiles()).absoluteString)
    XCTAssertEqual(reason(a), "ok")
    XCTAssertEqual(a.obj("file").str("name"), "Gate_B v2")
    XCTAssertEqual(a.obj("file").str("kind"), "pmtiles")
    // The same millisecond.
    let b = maps.importFile(uri: write("city.mbtiles", Array("SQLite format 3".utf8) + [0, 0, 0]).absoluteString)
    XCTAssertEqual(b.obj("file").str("id"), "1700000000001")
    XCTAssertEqual(b.obj("file").int("maxZoom"), 9)
    XCTAssertEqual(maps.list().map { $0.str("name") }, ["city", "Gate_B v2"])

    XCTAssertEqual(reason(maps.importFile(uri: write("x.pmtiles", [1, 2, 3]).absoluteString)), "UNSUPPORTED")
    let big = write("y", [UInt8](repeating: 0, count: 1_001))
    XCTAssertEqual(reason(maps.importFile(uri: big.absoluteString)), "TOO_LARGE")
    XCTAssertEqual(reason(maps.importFile(uri: "content://x")), "INVALID_PARAMS")
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path).count, 2, "no leftovers")
    XCTAssertFalse(maps.delete("../x"))
    XCTAssertFalse(maps.delete("17"))
    XCTAssertTrue(maps.delete("1700000000000"))
    XCTAssertEqual(maps.list().count, 1)
    XCTAssertEqual(MapFiles.cleanName("தமிழ்"), "map")
  }

  func testMapPrefs() {
    let s = FakeSettings()
    XCTAssertEqual(MapPrefs.map(s)["shareLocation"] as? Bool, false)
    XCTAssertEqual(MapPrefs.map(s).str("baseMap"), "online")
    MapPrefs.set(s, shareLocation: true, baseMap: nil)
    MapPrefs.set(s, shareLocation: nil, baseMap: "123")
    XCTAssertEqual(MapPrefs.map(s)["shareLocation"] as? Bool, true)
    XCTAssertEqual(MapPrefs.map(s).str("baseMap"), "123")
  }

  func testBurstFramesFillGaps() {
    func p(_ seq: UInt32) -> BurstPacket { BurstPacket(seq: seq, offsetMs: 0, payload: [UInt8(seq & 0xFF)]) }
    XCTAssertEqual(BurstPlayer.frames([p(1), p(2), p(5)]), [[1], [2], nil, nil, [5]])
    XCTAssertEqual(BurstPlayer.frames([p(0), p(.max)]).count, 27, "a long gap is cut short")
    XCTAssertEqual(BurstPlayer.frames([]).count, 0)
  }

  func testSelfCertIsReusedUntilTheAddressChangesOrItExpires() throws {
    let now = Int64(Date().timeIntervalSince1970 * 1_000)
    let day: Int64 = 24 * 3_600 * 1_000
    let a = try XCTUnwrap(SelfCert.loadOrMake(dir: tmp, ip: "192.168.1.20", nowMs: now))
    let b = try XCTUnwrap(SelfCert.loadOrMake(dir: tmp, ip: "192.168.1.20", nowMs: now + 700 * day))
    XCTAssertEqual(a.fingerprint, b.fingerprint)
    XCTAssertEqual(a.keyX963, b.keyX963)
    let late = try XCTUnwrap(SelfCert.loadOrMake(dir: tmp, ip: "192.168.1.20", nowMs: now + 800 * day))
    XCTAssertNotEqual(a.fingerprint, late.fingerprint)
    let c = try XCTUnwrap(SelfCert.loadOrMake(dir: tmp, ip: "10.0.0.9", nowMs: now + 800 * day))
    XCTAssertNotEqual(late.fingerprint, c.fingerprint)
    XCTAssertEqual(a.fingerprint.count, 95)
    // Checked with `openssl x509` outside the test.
    if let out = ProcessInfo.processInfo.environment["WT_CERT_OUT"] {
      try Data(a.certDer).write(to: URL(fileURLWithPath: out))
    }
  }
}
