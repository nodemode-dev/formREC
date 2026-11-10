// Finishes what the broadcast extension could not: the system may end the extension as soon as the broadcast stops,
// before the last chunks are sent. They wait in the App Group's spool, and the app sends them when it is opened.

import Foundation

enum PendingUploads {
    /// Resume every unfinished upload in the spool. Returns how many there were.
    @discardableResult
    static func resume() async -> Int {
        guard let pairing = SharedSettings.loadPairing(), let spool = try? SharedSettings.spoolRoot() else { return 0 }
        let uploaders = ChunkUploader.pending(spool: spool, client: FormRecClient(pairing))
        for uploader in uploaders { await uploader.resume() }
        return uploaders.count
    }
}
