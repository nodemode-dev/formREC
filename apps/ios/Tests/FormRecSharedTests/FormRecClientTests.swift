// The client's requests, checked against what src/features/phone/handler.ts and native.ts require (apps/mobile-api.md):
// the Origin on every POST (handler.ts sameOrigin), the device cookie, the NewNativeSchema body, seq in the query.

import XCTest
import Foundation
@testable import FormRecShared

final class FormRecClientTests: XCTestCase {
    func testPairingPostsCodeAndNameWithTheListenersOwnOriginAndReadsTheCookie() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 201, json: ["device": ["id": "d1", "name": "Maya"]], headers: ["Set-Cookie": "__Host-formrec_device=abc123; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=100"]) }
        let result = try await computer.client(pinned: "AA:BB", cookie: nil).pair(code: "123456", name: "Maya's iPhone")
        XCTAssertEqual(result.cookie, "__Host-formrec_device=abc123")
        let seen = try XCTUnwrap(computer.requests.first)
        XCTAssertEqual(seen.method, "POST")
        XCTAssertEqual(seen.path, "/api/pair")
        XCTAssertEqual(seen.headers["Origin"], "https://\(computer.host):8771")
        XCTAssertEqual(seen.headers["Content-Type"], "application/json")
        XCTAssertEqual(seen.json?["code"] as? String, "123456")
        XCTAssertEqual(seen.json?["name"] as? String, "Maya's iPhone")
        XCTAssertNil(seen.headers["Cookie"])
    }

    func testAWrongCodeSurfacesTheServersWordsAsAFinalError() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 403, json: ["error": "that code is wrong or has expired; ask the host for a new one"]) }
        do {
            _ = try await computer.client(cookie: nil).pair(code: "000000", name: "x")
            XCTFail("expected an error")
        } catch let FormRecError.server(status, message, final) {
            XCTAssertEqual(status, 403)
            XCTAssertTrue(message.contains("wrong or has expired"))
            XCTAssertTrue(final)
        }
    }

    func testAPairedReplyWithoutACookieIsAnError() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 201, json: ["device": ["id": "d1", "name": "x"]]) }
        do {
            _ = try await computer.client(cookie: nil).pair(code: "123456", name: "x")
            XCTFail("expected an error")
        } catch FormRecError.server(_, let message, _) {
            XCTAssertTrue(message.contains("no cookie"))
        }
    }

    func testCheckPairingIsAGetWithTheCookieAndNoOrigin() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 200, json: ["device": ["id": "d", "name": "n"], "takes": []]) }
        let ok = try await computer.client().checkPairing()
        XCTAssertTrue(ok)
        let seen = computer.requests[0]
        XCTAssertEqual(seen.method, "GET")
        XCTAssertEqual(seen.path, "/phone/api/me")
        XCTAssertEqual(seen.headers["Cookie"], "__Host-formrec_device=tok")
        XCTAssertNil(seen.headers["Origin"])
        computer.handler = { _ in Reply(status: 401, json: ["error": "pair this phone first"]) }
        let stillOK = try await computer.client().checkPairing()
        XCTAssertFalse(stillOK)
    }

    func testCreateUploadBodyMatchesNewNativeSchema() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 201, json: ["id": "n0123456789abcdef01234567", "next": 0, "chunkLimit": 16_777_216]) }
        let id = try await computer.client().createUpload(mode: "screen", title: "Standup")
        XCTAssertEqual(id, "n0123456789abcdef01234567")
        let seen = computer.requests[0]
        XCTAssertEqual(seen.path, "/phone/api/native/uploads")
        XCTAssertEqual(seen.headers["Origin"], "https://\(computer.host):8771")
        XCTAssertEqual(seen.headers["Cookie"], "__Host-formrec_device=tok")
        // native.ts: mode is one of screen, camera, audio; source one of ios-broadcast, android-projection, other.
        XCTAssertEqual(Set(seen.json?.keys.map { $0 } ?? []), ["mode", "title", "source"])
        XCTAssertEqual(seen.json?["mode"] as? String, "screen")
        XCTAssertEqual(seen.json?["source"] as? String, "ios-broadcast")
        XCTAssertEqual(seen.json?["title"] as? String, "Standup")
        // The upload id the client uses later must match native.ts's UPLOAD_ID.
        XCTAssertNotNil(id.range(of: "^n[a-f0-9]{24}$", options: .regularExpression))
    }

    func testAChunkIsPostedRawWithSeqInTheQuery() async throws {
        let computer = StubComputer()
        computer.handler = { _ in Reply(status: 200, json: ["accepted": true, "next": 3, "bytes": 5]) }
        let reply = try await computer.client().sendChunk(id: "n0123456789abcdef01234567", seq: 2, data: Data([0, 1, 2, 3, 4]))
        XCTAssertEqual(reply, .accepted(next: 3))
        let seen = computer.requests[0]
        XCTAssertEqual(seen.method, "POST")
        XCTAssertEqual(seen.path, "/phone/api/native/uploads/n0123456789abcdef01234567/chunks")
        XCTAssertEqual(seen.query, ["seq": "2"])
        XCTAssertEqual(seen.body, Data([0, 1, 2, 3, 4]))
        XCTAssertEqual(seen.headers["Content-Type"], "application/octet-stream")
        XCTAssertEqual(seen.headers["Origin"], "https://\(computer.host):8771")
    }

    func testEveryChunkAnswerIsAValueTheUploaderCanActOn() async throws {
        let computer = StubComputer()
        let client = computer.client()
        func answer(_ reply: Reply) async throws -> ChunkReply {
            computer.handler = { _ in reply }
            return try await client.sendChunk(id: "x", seq: 1, data: Data([1]))
        }
        let behind = try await answer(Reply(status: 200, json: ["accepted": false, "next": 4]))
        XCTAssertEqual(behind, .behind(next: 4))
        let ahead = try await answer(Reply(status: 409, json: ["error": "chunk 1 is ahead", "next": 0]))
        XCTAssertEqual(ahead, .ahead(next: 0))
        let busy = try await answer(Reply(status: 429, json: ["error": "too many"]))
        XCTAssertEqual(busy, .retry("too many"))
        let broken = try await answer(Reply(status: 503, json: ["error": "later"]))
        XCTAssertEqual(broken, .retry("later"))
        let notMP4 = try await answer(Reply(status: 415, json: ["error": "not an MP4", "final": true]))
        XCTAssertEqual(notMP4, .fatal("not an MP4"))
        let tooBig = try await answer(Reply(status: 413, json: ["error": "too large", "final": true]))
        XCTAssertEqual(tooBig, .fatal("too large"))
        let finalConflict = try await answer(Reply(status: 409, json: ["error": "complete", "final": true, "next": 2]))
        XCTAssertEqual(finalConflict, .fatal("complete"))
    }

    func testStatusCompleteAndDiscardShapes() async throws {
        let computer = StubComputer()
        let client = computer.client()
        computer.handler = { _ in Reply(status: 200, json: ["id": "n1", "state": "receiving", "next": 2, "bytes": 99]) }
        let status = try await client.status(of: "n1")
        XCTAssertEqual(status.next, 2)
        XCTAssertEqual(status.bytes, 99)
        XCTAssertEqual(computer.requests[0].method, "GET")
        XCTAssertEqual(computer.requests[0].path, "/phone/api/native/uploads/n1")

        computer.handler = { _ in Reply(status: 200, json: ["id": "r1", "title": "Standup", "durationMs": 4200]) }
        let recording = try await client.complete(id: "n1", title: "Standup")
        XCTAssertEqual(recording.durationMs, 4200)
        let complete = computer.requests[1]
        XCTAssertEqual(complete.path, "/phone/api/native/uploads/n1/complete")
        XCTAssertEqual(complete.method, "POST")
        XCTAssertEqual(complete.json?["title"] as? String, "Standup")

        computer.handler = { _ in Reply(status: 200, json: ["discarded": "n1"]) }
        await client.discard(id: "n1")
        XCTAssertEqual(computer.requests[2].path, "/phone/api/native/uploads/n1/discard")
        XCTAssertEqual(computer.requests[2].headers["Origin"], "https://\(computer.host):8771")
    }

    func testANetworkFailureIsANetworkErrorNotAServerAnswer() async throws {
        let computer = StubComputer()
        computer.handler = { _ in throw URLError(.notConnectedToInternet) }
        do {
            _ = try await computer.client().sendChunk(id: "x", seq: 0, data: Data([1]))
            XCTFail("expected an error")
        } catch FormRecError.network {
        }
    }
}
