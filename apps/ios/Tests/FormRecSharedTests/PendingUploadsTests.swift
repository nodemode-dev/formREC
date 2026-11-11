// The pending upload queue: what the broadcast extension left in the spool is found and finished by the app.

import XCTest
import Foundation
@testable import FormRecShared

final class PendingUploadsTests: XCTestCase {
    private var spool = URL(fileURLWithPath: "/")

    override func setUpWithError() throws {
        spool = FileManager.default.temporaryDirectory.appendingPathComponent("formrec-pending-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: spool, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: spool)
    }

    /// Leave an upload in the spool the way ChunkUploader does: chunk files and state.json.
    @discardableResult
    private func leave(_ name: String, chunks: [String], sent: Int = 0, finished: Bool, touched: Date = Date(), remote: String? = nil) throws -> URL {
        let folder = spool.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for (i, text) in chunks.enumerated().dropFirst(sent) { try Data(text.utf8).write(to: folder.appendingPathComponent(String(format: "%08d.chunk", i))) }
        var state = ChunkUploader.State(localID: name, title: "Pending \(name)", mode: "screen")
        state.count = chunks.count
        state.sent = sent
        state.finished = finished
        state.touched = touched
        state.remoteID = remote
        try JSONEncoder().encode(state).write(to: folder.appendingPathComponent("state.json"))
        return folder
    }

    private func waitFor(_ condition: () -> Bool, seconds: Double = 20) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition() && Date() < deadline { try await Task.sleep(nanoseconds: 100_000_000) }
    }

    func testFindsEveryUnfinishedUploadAndSendsItsChunksInOrder() async throws {
        let server = FakeUploadServer()
        try leave("a", chunks: ["a0", "a1", "a2"], finished: true)
        let count = await PendingUploads.resume(spool: spool, client: server.computer.client())
        XCTAssertEqual(count, 1)
        try await waitFor { server.completed == 1 }
        XCTAssertEqual(server.chunks, ["a0", "a1", "a2"].map { Data($0.utf8) })
        XCTAssertEqual(server.completed, 1)
    }

    func testAnEmptySpoolHasNothingToResume() async {
        let server = FakeUploadServer()
        let count = await PendingUploads.resume(spool: spool, client: server.computer.client())
        XCTAssertEqual(count, 0)
        XCTAssertTrue(server.computer.requests.isEmpty)
    }

    func testAFolderWithoutStateIsIgnored() async throws {
        try FileManager.default.createDirectory(at: spool.appendingPathComponent("junk"), withIntermediateDirectories: true)
        let server = FakeUploadServer()
        let count = await PendingUploads.resume(spool: spool, client: server.computer.client())
        XCTAssertEqual(count, 0)
    }

    func testAnUploadWhoseExtensionIsLongGoneIsFinishedWithWhatWasRecorded() async throws {
        let server = FakeUploadServer()
        try leave("old", chunks: ["o0", "o1"], finished: false, touched: Date().addingTimeInterval(-3600))
        _ = await PendingUploads.resume(spool: spool, client: server.computer.client())
        try await waitFor { server.completed == 1 }
        XCTAssertEqual(server.completed, 1, "an upload untouched for ten minutes is completed with its chunks")
        XCTAssertEqual(server.chunks.count, 2)
    }

    func testARecentUnfinishedUploadIsLeftForItsExtension() async throws {
        let server = FakeUploadServer()
        try leave("live", chunks: ["l0"], finished: false)
        _ = await PendingUploads.resume(spool: spool, client: server.computer.client())
        try await waitFor { server.chunks.count == 1 }
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(server.chunks.count, 1)
        XCTAssertEqual(server.completed, 0, "still recording: not completed")
    }

    func testPairingAndLastResultSurviveARoundTripThroughTheSharedSettings() throws {
        let container = FileManager.default.temporaryDirectory.appendingPathComponent("formrec-group-\(UUID().uuidString)", isDirectory: true)
        setenv("FORMREC_IOS_CONTAINER", container.path, 1)
        defer { unsetenv("FORMREC_IOS_CONTAINER"); try? FileManager.default.removeItem(at: container) }
        let root = try SharedSettings.spoolRoot()
        XCTAssertEqual(root.lastPathComponent, "Spool")
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.path))

        let pairing = Pairing(host: "192.168.1.20", port: 8771, fingerprint: "AA:BB", cookie: "__Host-formrec_device=t", deviceName: "Maya")
        XCTAssertEqual(pairing.base.absoluteString, "https://192.168.1.20:8771")
        SharedSettings.save(pairing)
        XCTAssertEqual(SharedSettings.loadPairing(), pairing)
        SharedSettings.save(nil as Pairing?)
        XCTAssertNil(SharedSettings.loadPairing())
        SharedSettings.defaults.removeObject(forKey: "lastResult")
    }
}
