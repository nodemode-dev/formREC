// What the app and its broadcast extension share: which computer FormRec is paired with, and how the last upload went.
// Both targets are in one App Group, so they read the same UserDefaults suite and the same container folder.
// https://developer.apple.com/documentation/xcode/configuring-app-groups

import Foundation

/// The computer this phone is paired with. `fingerprint` pins its self-signed certificate (see apps/mobile-api.md, 1).
struct Pairing: Codable, Equatable {
    var host: String
    var port: Int
    /// SHA-256 of the certificate's DER bytes, upper-case hex pairs joined by colons.
    var fingerprint: String
    /// The `name=value` pair from the pairing reply's Set-Cookie, sent back as the Cookie header.
    var cookie: String
    var deviceName: String

    var base: URL {
        var parts = URLComponents()
        parts.scheme = "https"
        parts.host = host
        parts.port = port
        return parts.url!
    }
}

/// How the last upload ended, for the app to show.
struct UploadResult: Codable, Equatable {
    var title: String
    var recordingId: String?
    var error: String?
    var at: Date
}

enum SharedSettings {
    /// The group's identifier comes from Info.plist (FormRecAppGroup), so a fork changes it in one place (project.yml).
    static var groupID: String {
        Bundle.main.object(forInfoDictionaryKey: "FormRecAppGroup") as? String ?? "group.ai.nodemode.formrec"
    }

    static var defaults: UserDefaults {
        UserDefaults(suiteName: groupID) ?? .standard
    }

    /// The group's container folder (nil only when the App Group entitlement is missing).
    static var container: URL? {
        #if canImport(Darwin)
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID)
        #else
        // No App Groups outside Apple platforms: the folder FORMREC_IOS_CONTAINER names (the tests set it), else none.
        ProcessInfo.processInfo.environment["FORMREC_IOS_CONTAINER"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        #endif
    }

    /// Where unsent chunks wait: private to the app and its extension.
    static func spoolRoot() throws -> URL {
        guard let container else { throw FormRecError.setup("The App Group \(groupID) is not set up for this build.") }
        let root = container.appendingPathComponent("Spool", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    static func loadPairing() -> Pairing? {
        guard let data = defaults.data(forKey: "pairing") else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: data)
    }

    static func save(_ pairing: Pairing?) {
        if let pairing, let data = try? JSONEncoder().encode(pairing) {
            defaults.set(data, forKey: "pairing")
        } else {
            defaults.removeObject(forKey: "pairing")
        }
    }

    static func lastResult() -> UploadResult? {
        guard let data = defaults.data(forKey: "lastResult") else { return nil }
        return try? JSONDecoder().decode(UploadResult.self, from: data)
    }

    static func save(_ result: UploadResult) {
        if let data = try? JSONEncoder().encode(result) { defaults.set(data, forKey: "lastResult") }
    }
}
