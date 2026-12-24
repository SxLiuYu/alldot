// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SonioxSpeech",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "SonioxSpeech", targets: ["SonioxSpeech"])],
    dependencies: [.package(path: "../StardiveProtocol")],
    targets: [
        .target(name: "SonioxSpeech", dependencies: ["StardiveProtocol"]),
        .testTarget(
            name: "SonioxSpeechTests",
            dependencies: ["SonioxSpeech"],
            resources: [.copy("Fixtures")]
        ),
    ],
    swiftLanguageModes: [.v5]
)
