// FormRec's phone API over HTTPS to the paired computer (apps/mobile-api.md): pairing, and the chunked MP4 upload.
// The computer's certificate is self-signed, so the client trusts exactly the certificate whose SHA-256 the person
// confirmed at pairing and nothing else. Used by the app and by the broadcast extension.

import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif
#if canImport(Security)
import Security
#endif
#if canImport(FoundationNetworking)
// On Linux URLSession lives in its own module.
import FoundationNetworking
#endif

enum FormRecError: Error, LocalizedError {
    case setup(String)
    case server(status: Int, message: String, final: Bool)
    case untrusted(String)
    case network(String)

    var errorDescription: String? {
        switch self {
        case .setup(let m), .untrusted(let m), .network(let m): return m
        case .server(_, let m, _): return m
        }
    }
}

/// What the computer said about one chunk.
enum ChunkReply: Equatable {
    /// Stored; the computer now holds `next` chunks.
    case accepted(next: Int)
    /// Already held (a reply was lost); the computer holds `next`.
    case behind(next: Int)
    /// Sent ahead of what the computer holds; resume from `next`.
    case ahead(next: Int)
    /// Try again after a wait (5xx, 429).
    case retry(String)
    /// Never retry (not an MP4, too large, the upload is complete or gone).
    case fatal(String)
}

struct UploadStatus: Decodable {
    var id: String
    var state: String
    var next: Int
    var bytes: Int
}

struct CompletedRecording: Decodable {
    var id: String
    var title: String
    var durationMs: Int
}

/// "AA:BB:..." of the SHA-256 of a certificate's DER bytes: how FormRec prints its fingerprint.
func fingerprint(ofDER der: Data) -> String {
    #if canImport(CryptoKit)
    let digest = Array(SHA256.hash(data: der))
    #else
    let digest = PortableSHA256.hash(der)
    #endif
    return digest.map { String(format: "%02X", $0) }.joined(separator: ":")
}

#if canImport(Security)
func fingerprint(of certificate: SecCertificate) -> String {
    fingerprint(ofDER: SecCertificateCopyData(certificate) as Data)
}
#endif

/// The pinning rule, apart from any TLS stack so it can be tested everywhere: with a pin, only a certificate whose
/// fingerprint equals it (case aside) is accepted, whatever the host name or the system store say; with no pin
/// (the one request that observes the certificate for the pairing screen) any certificate is accepted.
enum PinPolicy {
    static func accepts(seen: String, pinned: String?) -> Bool {
        guard let pinned else { return true }
        return seen.caseInsensitiveCompare(pinned) == .orderedSame
    }
}

final class FormRecClient: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let base: URL
    private let pinned: String?
    private let cookie: String?
    /// While pairing, the fingerprint the server presented (nothing is trusted yet: only observed).
    /// Written on the session's delegate queue, read by the caller: the lock makes that safe.
    var observed: String? {
        observedLock.lock()
        defer { observedLock.unlock() }
        return observedValue
    }
    private let observedLock = NSLock()
    private var observedValue: String?
    private let protocolClasses: [AnyClass]?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.httpShouldSetCookies = false
        #if !canImport(FoundationNetworking)
        // Not settable in swift-corelibs-foundation, where it is always false.
        config.waitsForConnectivity = false
        #endif
        if let protocolClasses { config.protocolClasses = protocolClasses }
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    /// `pinned == nil` only for the one request that observes the certificate before the person has confirmed it.
    /// `protocolClasses` is for tests: URLProtocol classes that answer in place of the network.
    init(base: URL, pinned: String?, cookie: String? = nil, protocolClasses: [AnyClass]? = nil) {
        self.base = base
        self.pinned = pinned
        self.cookie = cookie
        self.protocolClasses = protocolClasses
    }

    convenience init(_ pairing: Pairing) {
        self.init(base: pairing.base, pinned: pairing.fingerprint, cookie: pairing.cookie)
    }

    // MARK: Trust

    // swift-corelibs-foundation (Linux) offers no server trust object to a delegate, so the certificate pin cannot be
    // enforced there: PinPolicy and fingerprint(ofDER:) hold the rule and are tested directly (apps/ios/README.md).
    #if canImport(Security)
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let seen = fingerprint(of: leaf)
        observedLock.lock()
        observedValue = seen
        observedLock.unlock()
        // Pinned: only the certificate the person confirmed, whatever the host name or the system store say.
        // Unpinned: observing for the pairing screen; the request carries nothing secret (GET /phone/api/me).
        if PinPolicy.accepts(seen: seen, pinned: pinned) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
    #endif

    // MARK: Requests

    private func request(_ path: String, method: String = "GET", json: Encodable? = nil, body: Data? = nil, query: [String: String] = [:]) throws -> URLRequest {
        var parts = URLComponents(url: base.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var request = URLRequest(url: parts.url!)
        request.httpMethod = method
        // The listener refuses a POST whose Origin is not its own (apps/mobile-api.md, 2).
        if method != "GET" { request.setValue(base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin") }
        if let cookie { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        if let json {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(AnyEncodable(json))
        } else if body != nil {
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            #if canImport(FoundationNetworking)
            // swift-corelibs-foundation shows a URLProtocol only the request's own body, not an upload's `from:` data.
            request.httpBody = body
            #endif
        }
        return request
    }

    private func send(_ request: URLRequest, body: Data? = nil) async throws -> (Data, HTTPURLResponse) {
        do {
            #if canImport(FoundationNetworking)
            let (data, response) = try await session.data(for: request)
            #else
            let (data, response) = body != nil ? try await session.upload(for: request, from: body!) : try await session.data(for: request)
            #endif
            guard let http = response as? HTTPURLResponse else { throw FormRecError.network("The computer sent something that is not HTTP.") }
            return (data, http)
        } catch let error as FormRecError {
            throw error
        } catch let error as URLError where error.code == .cancelled || error.code == .serverCertificateUntrusted || error.code == .secureConnectionFailed {
            throw FormRecError.untrusted("This is not the computer FormRec was paired with (its certificate changed). Pair again.")
        } catch {
            throw FormRecError.network(error.localizedDescription)
        }
    }

    private func message(_ data: Data) -> (text: String, final: Bool, next: Int?) {
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return (object?["error"] as? String ?? "The computer did not accept that.", object?["final"] as? Bool ?? false, object?["next"] as? Int)
    }

    // MARK: Pairing

    /// Connect once and read the certificate's fingerprint, to show the person before they trust it.
    func observeFingerprint() async throws -> String {
        _ = try? await send(try request("/phone/api/me"))
        guard let observed else { throw FormRecError.network("Could not reach the computer at \(base.host ?? "that address"). Is FormRec's phone switch on, on the same network?") }
        return observed
    }

    /// Exchange the six-digit code for the device's cookie.
    func pair(code: String, name: String) async throws -> (cookie: String, deviceName: String) {
        let (data, http) = try await send(try request("/api/pair", method: "POST", json: PairBody(code: code, name: name)))
        guard http.statusCode == 201 else { throw FormRecError.server(status: http.statusCode, message: message(data).text, final: true) }
        let header = http.value(forHTTPHeaderField: "Set-Cookie") ?? ""
        guard let pair = header.split(separator: ";").first.map(String.init), pair.contains("=") else {
            throw FormRecError.server(status: 201, message: "The computer paired but sent no cookie.", final: true)
        }
        return (pair, name)
    }

    func checkPairing() async throws -> Bool {
        let (_, http) = try await send(try request("/phone/api/me"))
        return http.statusCode == 200
    }

    // MARK: Upload

    func createUpload(mode: String, title: String) async throws -> String {
        let (data, http) = try await send(try request("/phone/api/native/uploads", method: "POST", json: NewUpload(mode: mode, title: title, source: "ios-broadcast")))
        guard http.statusCode == 201, let id = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["id"] as? String else {
            let m = message(data)
            throw FormRecError.server(status: http.statusCode, message: m.text, final: http.statusCode == 401 || http.statusCode == 403)
        }
        return id
    }

    func status(of id: String) async throws -> UploadStatus {
        let (data, http) = try await send(try request("/phone/api/native/uploads/\(id)"))
        guard http.statusCode == 200 else { throw FormRecError.server(status: http.statusCode, message: message(data).text, final: http.statusCode == 404) }
        return try JSONDecoder().decode(UploadStatus.self, from: data)
    }

    /// Send chunk `seq`. Network failures throw (the caller waits and asks `status`); the computer's answers are values.
    func sendChunk(id: String, seq: Int, data chunk: Data) async throws -> ChunkReply {
        let (data, http) = try await send(try request("/phone/api/native/uploads/\(id)/chunks", method: "POST", body: chunk, query: ["seq": String(seq)]), body: chunk)
        let answer = message(data)
        switch http.statusCode {
        case 200:
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let next = object?["next"] as? Int ?? seq + 1
            return (object?["accepted"] as? Bool ?? true) ? .accepted(next: next) : .behind(next: next)
        case 409 where answer.next != nil && !answer.final: return .ahead(next: answer.next!)
        case 429, 500...599: return .retry(answer.text)
        default: return .fatal(answer.text)
        }
    }

    func complete(id: String, title: String) async throws -> CompletedRecording {
        let (data, http) = try await send(try request("/phone/api/native/uploads/\(id)/complete", method: "POST", json: CompleteBody(title: title)))
        guard http.statusCode == 200 else { throw FormRecError.server(status: http.statusCode, message: message(data).text, final: http.statusCode < 500 && http.statusCode != 429) }
        return try JSONDecoder().decode(CompletedRecording.self, from: data)
    }

    func discard(id: String) async {
        _ = try? await send(try request("/phone/api/native/uploads/\(id)/discard", method: "POST", json: Empty()))
    }

    private struct PairBody: Encodable { var code: String; var name: String }
    private struct NewUpload: Encodable { var mode: String; var title: String; var source: String }
    private struct CompleteBody: Encodable { var title: String }
    private struct Empty: Encodable {}
}

/// Lets `request` take any Encodable without a generic parameter on every call.
private struct AnyEncodable: Encodable {
    private let encodeValue: (Encoder) throws -> Void
    init(_ value: Encodable) { encodeValue = value.encode }
    func encode(to encoder: Encoder) throws { try encodeValue(encoder) }
}
