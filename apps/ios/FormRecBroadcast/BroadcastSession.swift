// One broadcast: the segment writer that makes the MP4 pieces, and the uploader that sends them in order.
// Segments are yielded into an AsyncStream from the writer's queue and consumed by one task, so they reach the spool
// in the order they were made even though each is written asynchronously.

import Foundation
import ReplayKit

final class BroadcastSession {
    private let writer: SegmentWriter
    private let uploader: ChunkUploader
    private let consumer: Task<Void, Never>
    private let continuation: AsyncStream<Data>.Continuation

    init(pairing: Pairing) throws {
        let (stream, continuation) = AsyncStream.makeStream(of: Data.self, bufferingPolicy: .unbounded)
        self.continuation = continuation
        let title = "iPhone screen, \(Date().formatted(date: .abbreviated, time: .shortened))"
        let uploader = try ChunkUploader(client: FormRecClient(pairing), spool: SharedSettings.spoolRoot(), title: title, mode: "screen")
        self.uploader = uploader
        writer = SegmentWriter { data in continuation.yield(data) }
        consumer = Task {
            for await segment in stream { try? await uploader.enqueue(segment) }
        }
    }

    func append(_ buffer: CMSampleBuffer, type: RPSampleBufferType) { writer.append(buffer, type: type) }
    func pause() { writer.pause() }
    func resume() { writer.resume() }

    /// Finish the file, wait for its last segments to be spooled, then send for a few seconds; the rest is the app's job.
    func finish(waitingUpTo seconds: TimeInterval) {
        let done = DispatchSemaphore(value: 0)
        writer.finish {
            self.continuation.finish()
            Task {
                await self.consumer.value
                try? await self.uploader.finish()
                _ = await self.uploader.waitUntilDone(timeout: seconds)
                done.signal()
            }
        }
        _ = done.wait(timeout: .now() + seconds + 2)
    }
}
