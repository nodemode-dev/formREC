// A fake computer for the unit tests: a URLProtocol that answers in place of the network, keyed by host name so each
// test has its own and a late request from an earlier test finds nobody. Requests are recorded for the assertions.

import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import FormRecShared

struct Seen {
    var method: String
    var path: String
    var query: [String: String]
    var headers: [String: String]
    var body: Data
    var json: [String: Any]? { (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] }
}

struct Reply {
    var status: Int
    var json: [String: Any] = [:]
    var headers: [String: String] = [:]
}

final class StubComputer: @unchecked Sendable {
    nonisolated(unsafe) private static var all: [String: StubComputer] = [:]
    private static let lock = NSLock()

    let host = "stub-\(UUID().uuidString.lowercased()).test"
    private let guardLock = NSLock()
    private var log: [Seen] = []
    /// Answers one request; throw a URLError to simulate the network failing.
    var handler: (Seen) throws -> Reply = { _ in Reply(status: 404) }

    init() {
        Self.lock.lock(); Self.all[host] = self; Self.lock.unlock()
    }

    var requests: [Seen] { guardLock.lock(); defer { guardLock.unlock() }; return log }
    func record(_ seen: Seen) { guardLock.lock(); log.append(seen); guardLock.unlock() }
    static func computer(for host: String?) -> StubComputer? { lock.lock(); defer { lock.unlock() }; return host.flatMap { all[$0] } }

    var base: URL { URL(string: "https://\(host):8771")! }
    func client(pinned: String? = "AA:BB", cookie: String? = "__Host-formrec_device=tok") -> FormRecClient {
        FormRecClient(base: base, pinned: pinned, cookie: cookie, protocolClasses: [StubProtocol.self])
    }
}

final class StubProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let computer = StubComputer.computer(for: request.url?.host) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let url = request.url!
        let query = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        let seen = Seen(method: request.httpMethod ?? "GET", path: url.path, query: query, headers: request.allHTTPHeaderFields ?? [:], body: readBody())
        computer.record(seen)
        do {
            let reply = try computer.handler(seen)
            let data = reply.json.isEmpty ? Data() : try JSONSerialization.data(withJSONObject: reply.json)
            var headers = reply.headers
            headers["Content-Type"] = "application/json"
            let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private func readBody() -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}

/// A computer that keeps uploads the way src/features/phone/native.ts does: chunks only in order, repeats ignored.
final class FakeUploadServer {
    let computer = StubComputer()
    private let lock = NSLock()
    private(set) var held: [Data] = []
    private(set) var created = 0
    private(set) var completed = 0
    /// Failures to inject: the next n chunk requests get this reply instead of being processed.
    var failNext: [Reply] = []
    /// After storing a chunk, drop the reply this many times (the client sees a network error and must ask status).
    var loseReplies = 0

    init() {
        computer.handler = { [unowned self] seen in try self.answer(seen) }
    }

    var chunks: [Data] { lock.lock(); defer { lock.unlock() }; return held }

    private func answer(_ seen: Seen) throws -> Reply {
        lock.lock(); defer { lock.unlock() }
        let parts = seen.path.split(separator: "/").map(String.init)
        guard parts.count >= 4, parts[0] == "phone", parts[1] == "api", parts[2] == "native" else { return Reply(status: 404, json: ["error": "no such route"]) }
        if parts.count == 4, seen.method == "POST" {
            created += 1
            return Reply(status: 201, json: ["id": "n0123456789abcdef01234567", "next": 0, "chunkLimit": 16_777_216])
        }
        if parts.count == 5, seen.method == "GET" {
            return Reply(status: 200, json: ["id": parts[4], "state": "receiving", "next": held.count, "bytes": held.reduce(0) { $0 + $1.count }])
        }
        switch parts.last {
        case "chunks":
            if !failNext.isEmpty { return failNext.removeFirst() }
            let seq = Int(seen.query["seq"] ?? "") ?? -1
            if seq < held.count { return Reply(status: 200, json: ["accepted": false, "next": held.count]) }
            if seq > held.count { return Reply(status: 409, json: ["error": "ahead", "next": held.count]) }
            held.append(seen.body)
            if loseReplies > 0 { loseReplies -= 1; throw URLError(.networkConnectionLost) }
            return Reply(status: 200, json: ["accepted": true, "next": held.count, "bytes": 0])
        case "complete":
            completed += 1
            return Reply(status: 200, json: ["id": "r1", "title": seen.json?["title"] as? String ?? "", "durationMs": 1000])
        default:
            return Reply(status: 404, json: ["error": "no such route"])
        }
    }
}
