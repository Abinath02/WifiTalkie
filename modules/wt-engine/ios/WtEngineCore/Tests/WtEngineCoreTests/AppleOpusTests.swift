// Apple's Opus codec against libopus, which Android and the web console use. Runs on the GitHub
// Mac; Windows has no such codec.
#if os(iOS) || os(macOS)
  import XCTest

  @testable import WtEngineCore

  /// 0.6 s of a 440 Hz tone at half scale, encoded by libopus (Chromium WebCodecs) the way Android
  /// sends voice: 16 kHz, 20 ms, 24 kbit/s. Holds both kinds of packet Opus uses: SILK and CELT.
  private let libopusTone = """
    4883109c51264a0a0000020bc2f06e4cbdf68b89c445229b64154a71d9cfed47fe891720ed3140e9a1eb519721bcb79042e28da613ee663a452d0b183a6da6fb17ed831bf585e313362bf50d4d13eb296f360af186c510
    48a8cbdf57de82122aa5a1ab40bd5e1f67e14c7f6ccac2531d0539ac0dffb7dd932ef81e10ee5a30c2249dd884eed160
    489eb22c09b4200ed32e2314e85c477d85faf1da38ab7dd8909dce5b8d9accf4dcde9b7d5dafc6dcda7893d662016340
    489eb22c1059d26100196cb4dd32e3e8241c37a83d42c52c1291f186962922362cc86f9fc2f09423f2e88a834da5d111234f876c6d32661340
    489eb22c09b42008fffb395a89c437c44e1ced89b44b6e2061a77a04682a93f90714f65513b936f3a4ac6bcd4ab149809addd1df15b7b65383
    489eb22c1059d266d14433368b5e081228ce28deee47fd9f120290b932146a94462dc833af27dbcece469801facaedeef7
    489eb22c1059d2581abc727fbf886e2019edbdbd29863f7df2836f3db5255e71deb243ce8b21efa77b7bd2b4e64b865b42
    489eb22c09b4200ed32e21f27602935b90d9576273b495dcc584b1bd6d3e58a14ae127dd33f270a43f1f10b666bb7ddb653950
    489eb22c1059d261001873b8e75b7817c1975f39e11e27af2d52bb3de63f5ae1143290972d4e677a80b5c9a349adba86853ff2ed566dc866
    489eb22c09b42008fffb2e01fb0b25677c455f053d154cef16f685c8819fec9c7be9c10b1885eee994cd74081f1206e4aa3917e42e80
    489eb22c1059d266d1453b425efa9575abab1d59a87b37469ee0f7096c0fbf9c314a33cbe567aba184d77cc3bbdda348b9c99bd178c0
    489eb22c09b41fffc0bf2da4d18020aa9520df2c371dd0cb17ba7806508d6fbde50d8a8c1deb1e73cbb7bfd43f29fe4665384dc321ca154e4680
    489eb22c09b4200e873582651494533dbf1ea16292b08d192574b34c89681a48bd4fd7c78b0f273fb12ec35fe306c5ff6bc0935820
    489eb22c1059d257c0e818f6a739f5187c2302d3827f7f9b78a65f6eafed6c6efce26472b36571c1b2f1576d41d7e7
    489eb22c1059d2609e02533423684fe0fecdd0b1bfb47180902f919436b7654f93144157792e7f601edc940413ecb39bbbdc4c50
    489eb22c1059d266d1448de0a0a184b67554714d1cbf235a791290a77ad0485100138896cc9477cf6ebb632ef82131ff37bc
    489eb22c09b42009400d57ab5aa00b0498c84ca3f9a9e4c8cf1a1739d4e63445d6bd2d220ef6e70764eaff1dba778a558d3d14decc198484
    489eb22c09b4200e87040bb49644092898223678b6f11bf60f42ee0bd02ed8124bc35497358600971382655bafc3a190
    489eb22c1059d261400d561865df44d00a0b92ebbab9efdd7e442deb30a1f599ae5bbe5a2fa9cb9195593b63d765054915fd69afaf8f09bbcd3cdf7551aece9dbb9375d2f57e1b03d6eeaf327abe17d5
    b8b06936d67680ae87eacf09b61dd7dafe802d07440c0812280671e9cb3b54b01f76c6fc9dfbd720da7dc94c021c6e218c0e8e563f2e1bdbce12971f2db40e357151bb387c2cdfad
    b8ad7e3540907a8650d0ea5087c2816a927d35f452a27a25a8b533d0e15ebe8136d04ad115639163af251ebb3b6505b29b35c034f7a3fc82c9a3d2e4ad0fa6ba6ebf676755940ef7ad
    b8ab27df76bb8662508db03a41617e13b049f85876043e71eb1430273af7ddeb0dc4cf311b8050d5e181aabeda81752b0b4fecf615b339bd9162e73e4859bc71a741b126cbad
    b8adb40a4d3f1df14a3221c9a24fe1cf99c74b9439716c57a78b38cb0a831f2fdd626dcece9ce1166f929d5a6312d6ea2df5e5c8dc928972e297dc735314571ca884a16c23ad
    b8abb9ccf37b4cc5596650ec182450eaf20e5743750a45a1312e55ebd52c36473264b0058d6829116874c5756d64eb8637ad9591cc532b7686983538d794ff36476caec6aa97ad
    b8acacdd2f49e2e94ae31febfba697ef14c61617626fdb0590eedd0ecf24c0c9ba32eab6a84e0c677d2ad07967d0521c7f27b1a21c4e71f9b11246ad3d0a868b28311d99f1ad
    b8adb23010af2086b5f12d5e2101f49e793060f8d9bcdcee0d358d45f3266006596bfce163a27646b17dfbf44cee33a113acce2704f7917161e114bfad
    b8ab27df76bb8662508db03a41617e03d0a5464ab82f21bad4e9f13b45638993153403a794b4441201c1a0ae73cd7971a6914523de462f715c3c9367ad
    b8adb40a4d3f1df14a3221c9a24fe1d20c30c69158fa494eb973d22513c759e8ecc571e25833a96eb946165ea45df3468b8f1a97604302b55128b611ad
    b8abb9ccf37b4cc5596650ec182450ee88e99f329765448090187412cfeb6a3d90b11ef28c575e87f139ecaea71fbd950fb74edcbf973266abd1554bad
    b8acacdd2f49e2e94ae31febfba697ef14f2be028a82cf9b5c005897b477449dd97af309899ba331863630e85c8d71f6c35892357eae4d6a8647ccf9ad
    """.split(separator: "\n").map { hex(String($0)) }

  final class AppleOpusTests: XCTestCase {
    private func tone(_ hz: Double, frame: Int) -> [Float] {
      (0..<320).map { Float(16_384 * sin(2 * Double.pi * hz * Double(frame * 320 + $0) / 16_000)) }
    }

    private func expectTone(_ pcm: [Float], _ hz: Double, _ label: String, line: UInt = #line) {
      let rising = zip(pcm, pcm.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
      XCTAssertEqual(Double(rising), hz * Double(pcm.count) / 48_000, accuracy: 3, "\(label): pitch", line: line)
      let rms = (pcm.reduce(0) { $0 + Double($1) * Double($1) } / Double(pcm.count)).squareRoot()
      XCTAssertEqual(rms, 0.5 / 2.0.squareRoot(), accuracy: 0.07, "\(label): level", line: line)
    }

    func testDecodesWhatAndroidSends() throws {
      let decoder = try XCTUnwrap(AppleOpusDecoder())
      let blocks = try libopusTone.map { try XCTUnwrap(decoder.decode($0)) }
      XCTAssertEqual(blocks.dropFirst(2).map(\.count), [Int](repeating: 960, count: 28), "20 ms in, 20 ms out")
      expectTone(Array(blocks.dropFirst(3).joined()), 440, "libopus")
    }

    func testEncodesPacketsAndroidCanPlay() throws {
      let encoder = try XCTUnwrap(AppleOpusEncoder())
      let decoder = try XCTUnwrap(AppleOpusDecoder())
      var packets: [[UInt8]] = []
      for f in 0..<50 {
        let out = try XCTUnwrap(encoder.encode(tone(440, frame: f)))
        XCTAssertLessThanOrEqual(out.count, 2)
        packets += out
      }
      XCTAssertGreaterThanOrEqual(packets.count, 48, "one packet per 20 ms")
      for p in packets {
        // RFC 6716 section 3.1: one mono frame of 20 ms in every packet.
        let config = p[0] >> 3
        let ms20: Bool = config < 12 ? config % 4 == 1 : (config < 16 ? config % 2 == 1 : config % 4 == 3)
        XCTAssertTrue(ms20, "TOC \(p[0])")
        XCTAssertEqual(p[0] & 0b100, 0, "mono")
        XCTAssertEqual(p[0] & 0b11, 0, "a single frame")
        XCTAssertLessThan(p.count, 400)
      }
      let mean = Double(packets.map(\.count).reduce(0, +)) / Double(packets.count)
      XCTAssertEqual(mean, 60, accuracy: 30, "about 24 kbit/s")
      let pcm = try packets.map { try XCTUnwrap(decoder.decode($0)) }
      expectTone(Array(pcm.dropFirst(3).joined()), 440, "own packets")
      // PROBE: printed once to check these packets with libopus by hand.
      print("::notice title=opus::" + packets.prefix(30).map { toHex($0) }.joined(separator: " "))
    }

    func testBrokenPacketsDoNotEndTheBurst() throws {
      let decoder = try XCTUnwrap(AppleOpusDecoder())
      let rng = Prng(3)
      for _ in 0..<500 { _ = decoder.decode(rng.bytes(rng.int(300))) }
      let blocks = libopusTone.compactMap { decoder.decode($0) }
      XCTAssertGreaterThanOrEqual(blocks.count, 28)
      expectTone(Array(blocks.suffix(20).joined()), 440, "after noise")
    }

    func testWrongBlockSizeIsRefused() throws {
      XCTAssertNil(try XCTUnwrap(AppleOpusEncoder()).encode([0, 0]))
      XCTAssertNil(try XCTUnwrap(AppleOpusDecoder()).decode([]))
    }
  }
#endif
