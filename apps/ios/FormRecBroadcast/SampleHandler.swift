// The Broadcast Upload Extension: ReplayKit gives it the phone's screen and sound as sample buffers while the person
// broadcasts from the system picker (Control Centre, or the Record button in the FormRec app), and it sends them to the
// paired computer as H.264 and AAC in a fragmented MP4, over the local network, through the chunked upload API.
// https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler
// RPBroadcastProcessMode is RPBroadcastProcessModeSampleBuffer in Info.plist (project.yml).

import ReplayKit

final class SampleHandler: RPBroadcastSampleHandler {
    private var session: BroadcastSession?

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let pairing = SharedSettings.loadPairing() else {
            finishBroadcastWithError(NSError(domain: "FormRec", code: 1, userInfo: [NSLocalizedDescriptionKey: "Open FormREC and pair it with your computer first."]))
            return
        }
        do {
            session = try BroadcastSession(pairing: pairing)
        } catch {
            finishBroadcastWithError(error)
        }
    }

    override func broadcastPaused() { session?.pause() }
    override func broadcastResumed() { session?.resume() }

    override func broadcastFinished() {
        // ReplayKit ends the process soon after this returns: finish the file and send what can be sent in a few seconds;
        // anything left stays in the spool for the app (PendingUploads).
        session?.finish(waitingUpTo: 8)
        session = nil
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        session?.append(sampleBuffer, type: sampleBufferType)
    }
}
