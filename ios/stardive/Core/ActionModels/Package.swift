// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ActionModels",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "ActionModels", targets: ["ActionModels"])],
    dependencies: [.package(path: "../StardiveProtocol")],
    targets: [
        .target(name: "ActionModels", dependencies: ["StardiveProtocol"]),
        .testTarget(
            name: "ActionModelsTests",
            dependencies: ["ActionModels", "StardiveProtocol"],
            exclude: ["Recordings"]
        ),
    ],
    swiftLanguageModes: [.v5]
)
