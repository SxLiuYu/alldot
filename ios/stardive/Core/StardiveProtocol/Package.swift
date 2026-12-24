// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "StardiveProtocol",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "StardiveProtocol", targets: ["StardiveProtocol"])],
    targets: [
        .target(name: "StardiveProtocol"),
        .testTarget(name: "StardiveProtocolTests", dependencies: ["StardiveProtocol"]),
    ],
    swiftLanguageModes: [.v5]
)
