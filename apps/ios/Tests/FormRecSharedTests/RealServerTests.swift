// The iOS app's shared client and uploader against a real FormRec (R1-12): tests/phone-ios-e2e.test.ts starts the
// phone server on port 0, makes an MP4 with ffmpeg and runs this file with the address in the environment
// (FORMREC_E2E_API, _TOKEN, _HOST, _PORT, _MP4, _CERT). Without them every test here is skipped with a message.
//
// On Linux, URLSession (swift-corelibs-foundation, libcurl) gives a delegate no server trust object, so the client's
// certificate pin cannot be enforced there; the wrapper makes libcurl trust exactly the computer's certificate file
// (CURL_CA_BUNDLE) and these tests check the pin rule on that certificate directly (PinningTests.swift too).

import XCTest
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import FormRecShared

final class RealServerTests: XCTestCase {
    private var api = ""
    private var token = ""
    private var host = ""
    private var port = 0
    private var mp4 = URL(fileURLWithPath: "/")
    private var certPath = ""
    private var spool = URL(fileURLWithPath: "/")

    override func setUpWithError() throws {
        let env = ProcessInfo.processInfo.environment
        guard let api = env["FORMREC_E2E_API"], let token = env["FORMREC_E2E_TOKEN"], let host = env["FORMREC_E2E_HOST"],
              let port = env["FORMREC_E2E_PORT"].flatMap(Int.init), let mp4 = env["FORMREC_E2E_MP4"], let cert = env["FORMREC_E2E_CERT"] else {
            throw XCTSkip("no real FormRec: run through tests/phone-ios-e2e.test.ts, which starts one and sets FORMREC_E2E_*")
        }
        (self.api, self.token, self.host, self.port, self.mp4, self.certPath) = (api, token, host, port, URL(fileURLWithPath: mp4), cert)
        spool = FileManager.default.temporaryDirectory.appendingPathComponent("formrec-ios-spool-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: spool, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: spool)
    }

    // MARK: The computer's own (loopback, token) API: what the person does in FormRec's Home.

    private func hostCall(_ path: String, method: String = "GET") async throws -> Any {
        var request = URLRequest(url: URL(string: "\(api)\(path)")!)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if method == "POST" {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data("{}".utf8)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertLessThan((response as! HTTPURLResponse).statusCode, 400, "\(method) \(path): \(String(decoding: data, as: UTF8.self))")
        return try JSONSerialization.jsonObject(with: data)
    }

    private func newCode() async throws -> String {
        let reply = try await hostCall("/api/guests/code", method: "POST") as! [String: Any]
        return reply["code"] as! String
    }

    private func shownFingerprint() async throws -> String {
        (try await hostCall("/api/phone") as! [String: Any])["fingerprint"] as! String
    }

    private func recordingIDs() async throws -> Set<String> {
        Set((try await hostCall("/api/recordings") as! [[String: Any]]).map { $0["id"] as! String })
    }

    /// The certificate file's DER bytes (PEM is base64 between the BEGIN and END lines).
    private func certificateDER() throws -> Data {
        let pem = try String(contentsOfFile: certPath, encoding: .utf8)
        let body = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        return try XCTUnwrap(Data(base64Encoded: body))
    }

    private func pairedClient(name: String = "Test iPhone") async throws -> (FormRecClient, Pairing) {
        let shown = try await shownFingerprint()
        // What the person compares on the pairing screen: the app's fingerprint of the certificate and the computer's.
        XCTAssertEqual(fingerprint(ofDER: try certificateDER()), shown)
        let code = try await newCode()
        let link = try XCTUnwrap(PairingLink.parse("https://\(host):\(port)/phone/#pair=\(code)"))
        let base = Pairing(host: link.host, port: link.port, fingerprint: shown, cookie: "", deviceName: name).base
        let (cookie, deviceName) = try await FormRecClient(base: base, pinned: shown).pair(code: link.code, name: name)
        let pairing = Pairing(host: link.host, port: link.port, fingerprint: shown, cookie: cookie, deviceName: deviceName)
        return (FormRecClient(pairing), pairing)
    }

    // MARK: Tests

    func testPairsWithTheCodeAndThePinnedCertificate() async throws {
        let (client, pairing) = try await pairedClient()
        XCTAssertTrue(pairing.cookie.hasPrefix("__Host-formrec_device="))
        let paired = try await client.checkPairing()
        XCTAssertTrue(paired)
        let stranger = FormRecClient(base: pairing.base, pinned: pairing.fingerprint, cookie: "__Host-formrec_device=not-a-device")
        let strangerPaired = try await stranger.checkPairing()
        XCTAssertFalse(strangerPaired)
    }

    func testAPairingCodeWorksOnceAndAWrongOneIsRefusedInWords() async throws {
        let shown = try await shownFingerprint()
        let code = try await newCode()
        let base = URL(string: "https://\(host):\(port)")!
        _ = try await FormRecClient(base: base, pinned: shown).pair(code: code, name: "First")
        do {
            _ = try await FormRecClient(base: base, pinned: shown).pair(code: code, name: "Second")
            XCTFail("a pairing code must work once")
        } catch let FormRecError.server(status, message, final) {
            XCTAssertEqual(status, 403, "devices.ts: a wrong, used or expired code is 403")
            XCTAssertFalse(message.isEmpty)
            XCTAssertTrue(final)
        }
    }

    func testTheChunkRulesAsTheServerAnswersThem() async throws {
        let (client, _) = try await pairedClient()
        let id = try await client.createUpload(mode: "screen", title: "Rules")
        let bytes = try Data(contentsOf: mp4)
        let half = bytes.count / 2

        // Ahead of the count: refused with where the computer is.
        let ahead = try await client.sendChunk(id: id, seq: 1, data: bytes.prefix(half))
        XCTAssertEqual(ahead, .ahead(next: 0))
        let first = try await client.sendChunk(id: id, seq: 0, data: bytes.prefix(half))
        XCTAssertEqual(first, .accepted(next: 1))
        // A lost reply: the same chunk again is acknowledged and ignored.
        let again = try await client.sendChunk(id: id, seq: 0, data: bytes.prefix(half))
        XCTAssertEqual(again, .behind(next: 1))
        let status = try await client.status(of: id)
        XCTAssertEqual(status.state, "receiving")
        XCTAssertEqual(status.next, 1)
        XCTAssertEqual(status.bytes, half)
        let second = try await client.sendChunk(id: id, seq: 1, data: bytes.suffix(from: half))
        XCTAssertEqual(second, .accepted(next: 2))

        // Not an MP4 at the start: never retried.
        let other = try await client.createUpload(mode: "screen", title: "Not video")
        let notVideo = try await client.sendChunk(id: other, seq: 0, data: Data("this is not an MP4 file at all".utf8))
        guard case .fatal = notVideo else { return XCTFail("expected fatal, got \(notVideo)") }

        await client.discard(id: id)
        await client.discard(id: other)
        do {
            _ = try await client.status(of: id)
            XCTFail("a discarded upload is gone")
        } catch let FormRecError.server(status, _, final) {
            XCTAssertEqual(status, 404)
            XCTAssertTrue(final)
        }
    }

    func testTheUploaderSendsARealMP4InSlicesAndItLandsInTheLibrary() async throws {
        let (client, _) = try await pairedClient()
        let before = try await recordingIDs()
        let bytes = try Data(contentsOf: mp4)
        let slice = 1 << 20
        XCTAssertGreaterThan(bytes.count, 2 * slice, "the test MP4 must span several slices")

        let uploader = try ChunkUploader(client: client, spool: spool, title: "From the iPhone tests", mode: "screen")
        var offset = 0
        while offset < bytes.count {
            try await uploader.enqueue(bytes.subdata(in: offset..<min(offset + slice, bytes.count)))
            offset += slice
        }
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 60)
        let failure = await uploader.state.failure
        XCTAssertTrue(done, "upload did not finish: \(failure ?? "still sending")")

        let after = try await recordingIDs()
        let made = after.subtracting(before)
        XCTAssertEqual(made.count, 1)
        let list = try await hostCall("/api/recordings") as! [[String: Any]]
        let recording = try XCTUnwrap(list.first { made.contains($0["id"] as! String) })
        XCTAssertEqual(recording["title"] as? String, "From the iPhone tests")
        XCTAssertGreaterThan(recording["durationMs"] as? Double ?? 0, 2000)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: spool.path), [], "a confirmed upload leaves nothing in the spool")
    }

    func testAnUploadFoundInTheSpoolIsFinishedByPendingUploads() async throws {
        let (client, _) = try await pairedClient()
        let bytes = try Data(contentsOf: mp4)
        // The extension was ended after spooling everything: the chunks and the state sit in the spool.
        let folder = spool.appendingPathComponent("left-behind", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let slice = 1 << 20
        var count = 0
        var offset = 0
        while offset < bytes.count {
            try bytes.subdata(in: offset..<min(offset + slice, bytes.count)).write(to: folder.appendingPathComponent(String(format: "%08d.chunk", count)))
            count += 1
            offset += slice
        }
        var state = ChunkUploader.State(localID: "left-behind", title: "Left behind", mode: "screen")
        state.count = count
        state.finished = true
        try JSONEncoder().encode(state).write(to: folder.appendingPathComponent("state.json"))
        let before = try await recordingIDs()

        let resumed = await PendingUploads.resume(spool: spool, client: client)
        XCTAssertEqual(resumed, 1)
        let deadline = Date().addingTimeInterval(60)
        var made: Set<String> = []
        while made.isEmpty && Date() < deadline {
            try await Task.sleep(nanoseconds: 300_000_000)
            made = try await recordingIDs().subtracting(before)
        }
        XCTAssertEqual(made.count, 1, "the pending upload should have become a recording")
    }
}
