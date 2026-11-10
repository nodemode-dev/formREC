// Writes the broadcast as a fragmented MP4 (H.264 video, AAC audio) and hands each piece to a closure as it is made:
// the initialization segment first (ftyp and an empty moov), then a media segment (moof and mdat) about every two
// seconds. Concatenated in order they are one playable MP4 file, which is what the computer's chunked upload wants.
// AVAssetWriter produces the pieces when its outputFileTypeProfile is .mpeg4AppleHLS and a delegate is set:
// https://developer.apple.com/documentation/avfoundation/avassetwriterdelegate
// https://developer.apple.com/documentation/avfoundation/avassetwriter/outputfiletypeprofile

import AVFoundation
import CoreMedia
import ReplayKit
import UniformTypeIdentifiers

final class SegmentWriter: NSObject, AVAssetWriterDelegate {
    private let writer: AVAssetWriter
    private var video: AVAssetWriterInput?
    private let appAudio: AVAssetWriterInput
    private let micAudio: AVAssetWriterInput
    private let onSegment: (Data) -> Void
    private var started = false
    private var failed = false
    /// Presentation times are shifted back by the time a pause took, so the picture and sound carry on without a gap.
    private var shift = CMTime.zero
    private var lastEnd = CMTime.invalid
    private var resumed = false

    init(segmentSeconds: Double = 2, onSegment: @escaping (Data) -> Void) {
        self.onSegment = onSegment
        writer = AVAssetWriter(contentType: UTType(AVFileType.mp4.rawValue)!)
        writer.outputFileTypeProfile = .mpeg4AppleHLS
        writer.preferredOutputSegmentInterval = CMTime(seconds: segmentSeconds, preferredTimescale: 1)
        writer.initialSegmentStartTime = .zero
        // The app's sound is stereo; the microphone, when the person switched it on in the picker, is mono.
        appAudio = SegmentWriter.audioInput(channels: 2)
        micAudio = SegmentWriter.audioInput(channels: 1)
        super.init()
        writer.delegate = self
        writer.add(appAudio)
        writer.add(micAudio)
    }

    private static func audioInput(channels: Int) -> AVAssetWriterInput {
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: channels,
            AVEncoderBitRateKey: channels == 1 ? 96_000 : 128_000,
        ])
        input.expectsMediaDataInRealTime = true
        return input
    }

    // MARK: Samples

    func append(_ buffer: CMSampleBuffer, type: RPSampleBufferType) {
        guard !failed, CMSampleBufferDataIsReady(buffer) else { return }
        switch type {
        case .video:
            guard let sample = retimed(buffer) else { return }
            if video == nil { startWriting(with: sample) }
            if let video, video.isReadyForMoreMediaData, started { video.append(sample) }
        case .audioApp:
            appendAudio(buffer, to: appAudio)
        case .audioMic:
            appendAudio(buffer, to: micAudio)
        @unknown default:
            break
        }
        if writer.status == .failed { failed = true }
    }

    private func appendAudio(_ buffer: CMSampleBuffer, to input: AVAssetWriterInput) {
        // Audio that arrives before the first picture has no session to belong to yet.
        guard started, let sample = retimed(buffer), input.isReadyForMoreMediaData else { return }
        input.append(sample)
    }

    /// The pause handling: after a resume, the first buffer of any kind sets how far everything after it is moved back.
    private func retimed(_ buffer: CMSampleBuffer) -> CMSampleBuffer? {
        var time = CMSampleBufferGetPresentationTimeStamp(buffer)
        if resumed, lastEnd.isValid {
            // lastEnd is on the source clock, so each pause adds its own gap to what earlier pauses took.
            shift = CMTimeAdd(shift, CMTimeSubtract(time, lastEnd))
            resumed = false
        }
        guard shift != .zero else {
            lastEnd = CMTimeAdd(time, CMSampleBufferGetDuration(buffer))
            return buffer
        }
        var timing = CMSampleTimingInfo(duration: CMSampleBufferGetDuration(buffer), presentationTimeStamp: CMTimeSubtract(time, shift), decodeTimeStamp: .invalid)
        var copy: CMSampleBuffer?
        CMSampleBufferCreateCopyWithNewTiming(allocator: kCFAllocatorDefault, sampleBuffer: buffer, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleBufferOut: &copy)
        time = CMTimeAdd(time, CMSampleBufferGetDuration(buffer))
        lastEnd = time
        return copy
    }

    func pause() { /* ReplayKit stops delivering samples; resume() notes that a gap follows. */ }
    func resume() { resumed = true }

    private func startWriting(with first: CMSampleBuffer) {
        guard let format = CMSampleBufferGetFormatDescription(first) else { return }
        let size = CMVideoFormatDescriptionGetDimensions(format)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: Int(size.width),
            AVVideoHeightKey: Int(size.height),
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 4_000_000,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                // A segment starts on a key frame, so the key frames come at least as often as the segments.
                AVVideoMaxKeyFrameIntervalDurationKey: 2,
                AVVideoExpectedSourceFrameRateKey: 30,
            ],
        ])
        input.expectsMediaDataInRealTime = true
        input.transform = SegmentWriter.transform(for: first)
        guard writer.canAdd(input) else { failed = true; return }
        writer.add(input)
        video = input
        guard writer.startWriting() else { failed = true; return }
        writer.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(first))
        started = true
    }

    /// ReplayKit marks each picture with the device's orientation (RPVideoSampleOrientationKey, a CGImagePropertyOrientation).
    /// A segmented file has one track and one transform, so the orientation at the start is the one the file keeps.
    private static func transform(for buffer: CMSampleBuffer) -> CGAffineTransform {
        guard let raw = CMGetAttachment(buffer, key: RPVideoSampleOrientationKey as CFString, attachmentModeOut: nil) as? NSNumber,
              let orientation = CGImagePropertyOrientation(rawValue: raw.uint32Value) else { return .identity }
        switch orientation {
        case .left: return CGAffineTransform(rotationAngle: .pi / 2)
        case .right: return CGAffineTransform(rotationAngle: -.pi / 2)
        case .down: return CGAffineTransform(rotationAngle: .pi)
        default: return .identity
        }
    }

    // MARK: Finishing

    /// Finish the file; the last segment arrives through the delegate before the completion handler runs.
    func finish(_ done: @escaping () -> Void) {
        guard started, writer.status == .writing else { return done() }
        video?.markAsFinished()
        appAudio.markAsFinished()
        micAudio.markAsFinished()
        writer.finishWriting(completionHandler: done)
    }

    // MARK: AVAssetWriterDelegate

    func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData segmentData: Data, segmentType: AVAssetSegmentType, segmentReport: AVAssetSegmentReport?) {
        // .initialization comes first and .separable after it; both go up in the order they arrive.
        onSegment(segmentData)
    }
}
