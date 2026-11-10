// The link FormRec's QR code carries: https://192.168.1.20:8771/phone/#pair=123456
// (apps/mobile-api.md, 1). Scanned, pasted or typed, it gives the computer's address, its port and the one-time code.

import Foundation

struct PairingLink: Equatable {
    var host: String
    var port: Int
    var code: String

    /// FormRec's guest listener port when a typed address leaves it out.
    static let defaultPort = 8771

    /// Accepts the full link, or "host", "host:port" with the code typed separately (pass it as `code`).
    static func parse(_ text: String, code typedCode: String = "") -> PairingLink? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme), url.scheme == "https", let host = url.host, !host.isEmpty else { return nil }
        var code = typedCode.filter(\.isNumber)
        if let fragment = url.fragment {
            for pair in fragment.split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1).map(String.init)
                if kv.count == 2, kv[0] == "pair" { code = kv[1].filter(\.isNumber) }
            }
        }
        guard code.count == 6 else { return nil }
        return PairingLink(host: host, port: url.port ?? defaultPort, code: code)
    }
}
