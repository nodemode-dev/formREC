// Finishes what the broadcast extension could not: the system may end the extension as soon as the broadcast stops,
// before the last chunks are sent. They wait in the App Group's spool, and the app sends them when it is opened.

import Foundation

enum PendingUploads {
    /// Resume every unfinished upload in the spool. Returns how many there were.
    @discardableResult
    static func resume() async -> Int {
        guard let pairing = SharedSettings.loadPairing(), let spool = try? SharedSettings.spoolRoot() else { return 0 }
        return await resume(spool: spool, client: FormRecClient(pairing))
    }

    /// The same for a given spool folder and client (what `resume()` does once the App Group and the pairing are known).
    @discardableResult
    static func resume(spool: URL, client: FormRecClient) async -> Int {
        let uploaders = ChunkUploader.pending(spool: spool, client: client)
        for uploader in uploaders { await uploader.resume() }
        return uploaders.count
    }
}
