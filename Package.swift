// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CapacitorNearbyLink",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "CapacitorNearbyLink", targets: ["NearbyLinkPlugin"]),
        .library(name: "NearbyLinkCore", targets: ["NearbyLinkCore"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        // Network.framework engine, key derivation and the pure policies:
        // no UIKit or Capacitor, so it builds and is tested on macOS too.
        .target(
            name: "NearbyLinkCore",
            path: "ios/Sources/NearbyLinkCore",
            resources: [.copy("PrivacyInfo.xcprivacy")]),
        // The Capacitor plugin (iOS only; empty elsewhere).
        .target(
            name: "NearbyLinkPlugin",
            dependencies: [
                "NearbyLinkCore",
                .product(name: "Capacitor", package: "capacitor-swift-pm", condition: .when(platforms: [.iOS])),
                .product(name: "Cordova", package: "capacitor-swift-pm", condition: .when(platforms: [.iOS]))
            ],
            path: "ios/Sources/NearbyLinkPlugin"),
        .testTarget(
            name: "NearbyLinkCoreTests",
            dependencies: ["NearbyLinkCore"],
            path: "ios/Tests/NearbyLinkCoreTests")
    ]
)
