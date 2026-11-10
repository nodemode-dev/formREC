// ChunkUploader: chunks reach the computer in order, a failure waits and asks where the computer is, nothing is lost
// or duplicated, a fatal answer stops, and the spool is cleared once the recording is made.

import XCTest
import Foundation
@testable import FormRecShared

final class ChunkUploaderTests: XCTestCase {
    private var spool = URL(fileURLWithPath: "/")

    override func setUpWithError() throws {
        spool = FileManager.default.temporaryDirectory.appendingPathComponent("formrec-spool-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: spool, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: spool)
    }

    private func chunk(_ n: Int) -> Data { Data("chunk-\(n)".utf8) }

    func testChunksArriveInOrderThenTheRecordingIsCompletedOnce() async throws {
        let server = FakeUploadServer()
        let uploader = try ChunkUploader(client: server.computer.client(), spool: spool, title: "Ordered", mode: "screen")
        for n in 0..<6 { try await uploader.enqueue(chunk(n)) }
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 20)
        XCTAssertTrue(done)
        XCTAssertEqual(server.chunks, (0..<6).map(chunk))
        XCTAssertEqual(server.created, 1)
        XCTAssertEqual(server.completed, 1)
        // The requests themselves: create first, complete last, the seqs 0...5 each once in order.
        let paths = server.computer.requests.map { $0.path.split(separator: "/").last.map(String.init) ?? "" }
        XCTAssertEqual(paths.first, "uploads")
        XCTAssertEqual(paths.last, "complete")
        let seqs = server.computer.requests.filter { $0.path.hasSuffix("/chunks") }.compactMap { $0.query["seq"] }
        XCTAssertEqual(seqs, ["0", "1", "2", "3", "4", "5"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: spool.path), [], "the spool is cleared after the recording is made")
    }

    func testAServerErrorIsRetriedAfterAskingWhereTheComputerIs() async throws {
        let server = FakeUploadServer()
        server.failNext = [Reply(status: 503, json: ["error": "busy"]), Reply(status: 429, json: ["error": "too many"])]
        let uploader = try ChunkUploader(client: server.computer.client(), spool: spool, title: "Retry", mode: "screen")
        try await uploader.enqueue(chunk(0))
        try await uploader.enqueue(chunk(1))
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 30)
        XCTAssertTrue(done)
        XCTAssertEqual(server.chunks, [chunk(0), chunk(1)])
        let requests = server.computer.requests
        XCTAssertGreaterThanOrEqual(requests.filter { $0.method == "GET" }.count, 2, "after each failure it asks the computer for its count")
        XCTAssertEqual(requests.filter { $0.path.hasSuffix("/chunks") }.count, 4, "two refused attempts and two accepted chunks")
    }

    func testALostReplyNeverDuplicatesOrSkipsAChunk() async throws {
        let server = FakeUploadServer()
        server.loseReplies = 1
        let uploader = try ChunkUploader(client: server.computer.client(), spool: spool, title: "Lost", mode: "screen")
        for n in 0..<3 { try await uploader.enqueue(chunk(n)) }
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 30)
        XCTAssertTrue(done)
        XCTAssertEqual(server.chunks, (0..<3).map(chunk))
    }

    func testAFatalAnswerStopsTheUploadAndKeepsTheChunks() async throws {
        let server = FakeUploadServer()
        server.failNext = [Reply(status: 415, json: ["error": "not an MP4", "final": true])]
        let uploader = try ChunkUploader(client: server.computer.client(), spool: spool, title: "Fatal", mode: "screen")
        try await uploader.enqueue(chunk(0))
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 10)
        XCTAssertFalse(done)
        let state = await uploader.state
        XCTAssertEqual(state.failure, "not an MP4")
        XCTAssertEqual(server.completed, 0)
        let kept = try FileManager.default.contentsOfDirectory(atPath: spool.appendingPathComponent(state.localID).path)
        XCTAssertTrue(kept.contains("00000000.chunk"))
    }

    func testChunksEnqueuedWhileSendingAreAllSent() async throws {
        let server = FakeUploadServer()
        let uploader = try ChunkUploader(client: server.computer.client(), spool: spool, title: "Live", mode: "screen")
        for n in 0..<10 {
            try await uploader.enqueue(chunk(n))
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try await uploader.finish()
        let done = await uploader.waitUntilDone(timeout: 20)
        XCTAssertTrue(done)
        XCTAssertEqual(server.chunks, (0..<10).map(chunk))
    }
}
