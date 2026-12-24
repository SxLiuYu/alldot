// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AgentLoop",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "AgentLoop", targets: ["AgentLoop"])],
    dependencies: [.package(path: "../StardiveProtocol")],
    targets: [
        .target(name: "AgentLoop", dependencies: ["StardiveProtocol"]),
        .testTarget(name: "AgentLoopTests", dependencies: ["AgentLoop", "StardiveProtocol"]),
    ],
    swiftLanguageModes: [.v5]
)
