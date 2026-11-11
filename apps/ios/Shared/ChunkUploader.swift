// Sends a recording's chunks to the computer in order and never loses one: each chunk is written to the App Group's
// spool folder before it is sent and deleted only after the computer confirms it. After any failure it waits (300 ms
// doubling to 5 s), asks the computer how many chunks it holds, and carries on from there. If the broadcast extension
// is ended by the system before everything is sent, the app finishes the job the next time it opens (PendingUploads).
// The wire contract is apps/mobile-api.md, section 3.

import Foundation

actor ChunkUploader {
    struct State: Codable {
        var localID: String
        var title: String
        var mode: String
        var remoteID: String?
        /// Chunks written to the spool, and chunks the computer has confirmed.
        var count = 0
        var sent = 0
        /// The recording has stopped: no more chunks, make the recording once all are sent.
        var finished = false
        var complete = false
        var failure: String?
        var touched = Date()
    }

    private(set) var state: State
    private let client: FormRecClient
    private let folder: URL
    private var pumping = false

    /// A new upload; its folder is made in the spool.
    init(client: FormRecClient, spool: URL, title: String, mode: String) throws {
        let id = UUID().uuidString
        self.client = client
        self.folder = spool.appendingPathComponent(id, isDirectory: true)
        self.state = State(localID: id, title: title, mode: mode)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Self.write(state, in: folder)
    }

    /// An upload left in the spool by an earlier run.
    init(client: FormRecClient, folder: URL) throws {
        self.client = client
        self.folder = folder
        self.state = try JSONDecoder().decode(State.self, from: Data(contentsOf: folder.appendingPathComponent("state.json")))
    }

    /// Every unfinished upload in the spool.
    static func pending(spool: URL, client: FormRecClient) -> [ChunkUploader] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: spool.path)) ?? []
        return names.compactMap { name -> ChunkUploader? in
            guard let uploader = try? ChunkUploader(client: client, folder: spool.appendingPathComponent(name, isDirectory: true)) else { return nil }
            return uploader
        }
    }

    // MARK: Writing

    /// Keep the next chunk (the bytes in order) and start sending if nothing is.
    func enqueue(_ data: Data) throws {
        #if os(iOS)
        // Readable after the first unlock, so the extension can spool while the phone is locked.
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try data.write(to: chunkURL(state.count), options: options)
        state.count += 1
        try save()
        kick()
    }

    /// No more chunks will come: send what is left, then ask the computer to make the recording.
    func finish() throws {
        state.finished = true
        try save()
        kick()
    }

    /// Wait until the pump is idle or the time is up. True when the recording was made.
    func waitUntilDone(timeout: TimeInterval) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !(state.complete || state.failure != nil) && Date() < deadline {
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        return state.complete
    }

    /// Carry on an upload found in the spool.
    func resume() {
        if !state.finished, Date().timeIntervalSince(state.touched) > 600 {
            // Its extension is long gone: what was recorded is all there will be.
            state.finished = true
            try? save()
        }
        kick()
    }

    // MARK: Sending

    private func kick() {
        guard !pumping, !state.complete, state.failure == nil else { return }
        pumping = true
        Task { await pump() }
    }

    private func pump() async {
        var wait: UInt64 = 300_000_000
        // No await sits between the last check of the loop and the end of this function, so a chunk enqueued while
        // sending is always picked up by this loop or by the next kick().
        defer { pumping = false }
        while state.failure == nil && !state.complete {
            do {
                if state.remoteID == nil {
                    guard state.count > 0 else { return }
                    state.remoteID = try await client.createUpload(mode: state.mode, title: state.title)
                    try save()
                }
                guard let remote = state.remoteID else { return }
                if state.sent < state.count {
                    let chunk = try Data(contentsOf: chunkURL(state.sent))
                    switch try await client.sendChunk(id: remote, seq: state.sent, data: chunk) {
                    case .accepted(let next), .behind(let next), .ahead(let next):
                        confirm(upTo: next)
                        wait = 300_000_000
                    case .retry:
                        try? await backOff(&wait, remote)
                    case .fatal(let message):
                        fail(message)
                    }
                } else if state.finished {
                    let recording = try await client.complete(id: remote, title: state.title)
                    state.complete = true
                    try save()
                    SharedSettings.save(UploadResult(title: recording.title, recordingId: recording.id, error: nil, at: Date()))
                    try? FileManager.default.removeItem(at: folder)
                    return
                } else {
                    return
                }
            } catch let error as FormRecError {
                if case .server(_, let message, let final) = error, final {
                    fail(message)
                } else {
                    try? await backOff(&wait, state.remoteID)
                }
            } catch {
                try? await backOff(&wait, state.remoteID)
            }
        }
    }

    /// Wait, then ask the computer where it is, so a lost reply never duplicates or skips a chunk.
    private func backOff(_ wait: inout UInt64, _ remote: String?) async throws {
        try await Task.sleep(nanoseconds: wait)
        wait = min(wait * 2, 5_000_000_000)
        if let remote, let status = try? await client.status(of: remote) { confirm(upTo: status.next) }
    }

    private func confirm(upTo next: Int) {
        let upTo = min(max(next, state.sent), state.count)
        for seq in state.sent..<upTo { try? FileManager.default.removeItem(at: chunkURL(seq)) }
        state.sent = upTo
        try? save()
    }

    private func fail(_ message: String) {
        state.failure = message
        try? save()
        SharedSettings.save(UploadResult(title: state.title, recordingId: nil, error: message, at: Date()))
    }

    private func chunkURL(_ seq: Int) -> URL {
        folder.appendingPathComponent(String(format: "%08d.chunk", seq))
    }

    private func save() throws {
        state.touched = Date()
        try Self.write(state, in: folder)
    }

    private static func write(_ state: State, in folder: URL) throws {
        try JSONEncoder().encode(state).write(to: folder.appendingPathComponent("state.json"), options: .atomic)
    }
}
