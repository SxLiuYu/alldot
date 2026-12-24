// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "RunnerClient",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "RunnerClient", targets: ["RunnerClient"])],
    dependencies: [.package(path: "../StardiveProtocol")],
    targets: [
        .target(name: "RunnerClient", dependencies: ["StardiveProtocol"]),
        .testTarget(name: "RunnerClientTests", dependencies: ["RunnerClient", "StardiveProtocol"]),
    ],
    swiftLanguageModes: [.v5]
)
