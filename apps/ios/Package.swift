// swift-tools-version:5.10
// SwiftPM package over the platform-independent part of the iOS app's Shared/ folder, so it builds and is tested
// with Swift on Linux (Foundation and FoundationNetworking) and on macOS, without Xcode. The files are named by path:
// nothing moved, so project.yml (the Xcode project) keeps compiling the same Shared/ folder. Not in the package: the
// AVFoundation segment writer (Shared/SegmentWriter.swift), the app (FormRec/) and the broadcast extension
// (FormRecBroadcast/), which need Xcode and a device. See README.md.
import PackageDescription

let package = Package(
    name: "FormRecShared",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [
        .library(name: "FormRecShared", targets: ["FormRecShared"]),
    ],
    targets: [
        .target(
            name: "FormRecShared",
            path: ".",
            exclude: ["Tests", "FormRecTests", "FormRec", "FormRecBroadcast", "Shared/SegmentWriter.swift", "project.yml", "README.md"],
            sources: [
                "Shared/PairingLink.swift",
                "Shared/SharedSettings.swift",
                "Shared/FormRecClient.swift",
                "Shared/ChunkUploader.swift",
                "Shared/PendingUploads.swift",
                "LinuxSupport",
            ]
        ),
        .testTarget(
            name: "FormRecSharedTests",
            dependencies: ["FormRecShared"],
            path: ".",
            exclude: ["Shared", "LinuxSupport", "FormRec", "FormRecBroadcast", "project.yml", "README.md"],
            sources: [
                "Tests/FormRecSharedTests",
                "FormRecTests/PairingLinkTests.swift",
            ]
        ),
    ]
)
