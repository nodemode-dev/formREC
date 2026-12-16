package ai.nodemode.formrec

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Bundle
import android.view.Surface
import android.view.WindowManager
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Encodes one track of a take to an MP4 file: the projection (a screen track) or the camera (`attach`, a camera track)
 * draws into the input surface of an H.264 MediaCodec, the microphone (when asked) is read with AudioRecord and
 * encoded to AAC by a second MediaCodec, and MediaMuxer writes both. Each codec drains on its own thread; the muxer
 * starts once every expected track has its format, and the video encoder is asked for a key frame then, so the file
 * starts on one. A camera's sensor orientation goes into the file as its rotation.
 */
class ScreenEncoder(
    private val context: Context,
    private val projection: MediaProjection?,
    private val microphone: Boolean,
    private val output: File,
    fixed: Size? = null,
    orientation: Int = 0,
    private val attach: ((Surface) -> Unit)? = null,
) {
    data class Size(val width: Int, val height: Int)

    companion object {
        private const val VIDEO = MediaFormat.MIMETYPE_VIDEO_AVC
        private const val AUDIO = MediaFormat.MIMETYPE_AUDIO_AAC
        private const val RATE = 44_100
        private const val TIMEOUT_US = 10_000L
        private const val LONG_SIDE = 1920

        fun screen(context: Context): Size {
            val bounds = context.getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
            return Size(bounds.width(), bounds.height())
        }

        fun encoded(screen: Size): Size {
            val scale = minOf(1.0, LONG_SIDE.toDouble() / maxOf(screen.width, screen.height))
            val even = { v: Double -> maxOf(2, (v.toInt() / 2) * 2) }
            return Size(even(screen.width * scale), even(screen.height * scale))
        }
    }

    val size: Size = fixed ?: encoded(screen(context))
    private val lock = Object()
    private val muxer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4).apply { setOrientationHint(orientation) }
    private var videoTrack = -1
    private var audioTrack = -1
    private var started = false
    private val ending = AtomicBoolean(false)
    private var video: MediaCodec? = null
    private var audio: MediaCodec? = null
    private var record: AudioRecord? = null
    private var display: VirtualDisplay? = null
    private val threads = mutableListOf<Thread>()
    private var firstUs = -1L
    private var lastUs = 0L
    @Volatile private var endedAt = 0L

    val durationMs: Long get() = synchronized(lock) { if (firstUs < 0) 0 else (lastUs - firstUs) / 1000 }

    @SuppressLint("MissingPermission")
    fun start() {
        val format = MediaFormat.createVideoFormat(VIDEO, size.width, size.height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, 8_000_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, 30)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 1_000_000L / 30)
        }
        val codec = MediaCodec.createEncoderByType(VIDEO)
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = codec.createInputSurface()
        codec.start()
        video = codec
        display = projection?.createVirtualDisplay(
            "FormREC", size.width, size.height, context.resources.configuration.densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, null,
        )
        attach?.invoke(surface)
        if (microphone) {
            val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val mic = AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, 8192) * 2)
            val aac = MediaCodec.createEncoderByType(AUDIO)
            aac.configure(MediaFormat.createAudioFormat(AUDIO, RATE, 1).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16_384)
            }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            aac.start()
            mic.startRecording()
            record = mic
            audio = aac
            threads += Thread({ feedAudio(mic, aac) }, "formrec-mic")
            threads += Thread({ drain(aac, false) }, "formrec-aac")
        }
        threads += Thread({ drain(codec, true) }, "formrec-h264")
        threads.forEach { it.start() }
    }

    private fun feedAudio(mic: AudioRecord, aac: MediaCodec) {
        val chunk = ByteArray(4096)
        while (true) {
            val done = ending.get()
            val read = if (done) 0 else mic.read(chunk, 0, chunk.size)
            val index = aac.dequeueInputBuffer(TIMEOUT_US)
            if (index < 0) continue
            val buffer = aac.getInputBuffer(index) ?: continue
            buffer.clear()
            val n = maxOf(0, read)
            buffer.put(chunk, 0, n)
            val us = System.nanoTime() / 1000 - n * 1_000_000L / (RATE * 2)
            aac.queueInputBuffer(index, 0, n, us, if (done) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
            if (done) return
        }
    }

    private fun drain(codec: MediaCodec, isVideo: Boolean) {
        val info = MediaCodec.BufferInfo()
        while (true) {
            val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                synchronized(lock) {
                    if (isVideo) videoTrack = muxer.addTrack(codec.outputFormat) else audioTrack = muxer.addTrack(codec.outputFormat)
                    if (videoTrack >= 0 && (!microphone || audioTrack >= 0) && !started) {
                        muxer.start()
                        started = true
                        video?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
                    }
                }
                continue
            }
            if (index < 0) {
                if (ending.get() && System.nanoTime() - endedAt > 4_000_000_000L) return
                continue
            }
            val buffer = codec.getOutputBuffer(index)
            val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
            synchronized(lock) {
                if (buffer != null && started && !config && info.size > 0) {
                    val track = if (isVideo) videoTrack else audioTrack
                    buffer.position(info.offset)
                    buffer.limit(info.offset + info.size)
                    muxer.writeSampleData(track, buffer, info)
                    if (isVideo) {
                        if (firstUs < 0) firstUs = info.presentationTimeUs
                        lastUs = maxOf(lastUs, info.presentationTimeUs)
                    }
                }
            }
            codec.releaseOutputBuffer(index, false)
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
        }
    }

    /** Ends the take: both codecs finish their streams, the muxer closes the file. Returns false when nothing was written. */
    fun stop(): Boolean {
        endedAt = System.nanoTime()
        if (!ending.compareAndSet(false, true)) return false
        runCatching { video?.signalEndOfInputStream() }
        threads.forEach { runCatching { it.join(5_000) } }
        runCatching { display?.release() }
        runCatching { record?.stop() }
        runCatching { record?.release() }
        runCatching { video?.stop() }
        runCatching { video?.release() }
        runCatching { audio?.stop() }
        runCatching { audio?.release() }
        val wrote = synchronized(lock) { started && firstUs >= 0 }
        runCatching { if (started) muxer.stop() }
        runCatching { muxer.release() }
        return wrote && output.length() > 0
    }
}
