// swift-tools-version:5.9
// WtEngineCore: the platform-free part of the iOS engine (Swift twin of engine/core in Kotlin).
// On iOS it builds with CryptoKit inside the Expo pod; `swift test` on Windows/Linux uses
// apple/swift-crypto, which offers the same API, so the same sources are checked against
// the shared spec/vectors.
import PackageDescription

let package = Package(
  name: "WtEngineCore",
  platforms: [.iOS(.v15), .macOS(.v12)],
  products: [.library(name: "WtEngineCore", targets: ["WtEngineCore"])],
  dependencies: [
    .package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"4.0.0")
  ],
  targets: [
    .target(
      name: "WtEngineCore",
      dependencies: [
        .product(name: "Crypto", package: "swift-crypto", condition: .when(platforms: [.linux, .windows]))
      ]),
    .testTarget(name: "WtEngineCoreTests", dependencies: ["WtEngineCore"]),
  ]
)
