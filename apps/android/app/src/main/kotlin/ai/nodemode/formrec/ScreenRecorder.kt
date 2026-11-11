package ai.nodemode.formrec

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import java.io.File

/**
 * Records the screen of a [MediaProjection] to an MP4 file (H.264, and AAC from the microphone when asked) with
 * [MediaRecorder] writing the file and a [VirtualDisplay] drawing into its surface. Pause and resume are
 * MediaRecorder's own (API 24). The file is finished when [stop] returns, which is when it can be uploaded.
 * https://developer.android.com/media/grow/media-projection
 */
class ScreenRecorder(
    private val context: Context,
    private val projection: MediaProjection,
    private val microphone: Boolean,
    private val output: File,
    /** The system ended the session (the person tapped the status bar chip, or the screen locked). */
    private val onProjectionStopped: () -> Unit,
) {
    private var recorder: MediaRecorder? = null
    private var display: VirtualDisplay? = null
    private var stopped = false

    private val callback = object : MediaProjection.Callback() {
        override fun onStop() {
            if (!stopped) onProjectionStopped()
        }
    }

    fun start() {
        val (screenWidth, screenHeight) = screenSize(context)
        val (width, height) = encoderSize(screenWidth, screenHeight)
        val density = context.resources.configuration.densityDpi
        output.parentFile?.mkdirs()

        @Suppress("DEPRECATION")
        val media = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else MediaRecorder()
        if (microphone) media.setAudioSource(MediaRecorder.AudioSource.MIC)
        media.setVideoSource(MediaRecorder.VideoSource.SURFACE)
        media.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        media.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
        if (microphone) {
            media.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            media.setAudioEncodingBitRate(128_000)
            media.setAudioSamplingRate(44_100)
        }
        media.setVideoSize(width, height)
        media.setVideoFrameRate(30)
        media.setVideoEncodingBitRate(6_000_000)
        media.setOutputFile(output.absolutePath)
        media.prepare()
        recorder = media

        // Android 14: a callback must be registered before createVirtualDisplay, and a token makes one display only.
        projection.registerCallback(callback, Handler(Looper.getMainLooper()))
        display = projection.createVirtualDisplay(
            "FormRec", width, height, density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, media.surface, null, null,
        )
        media.start()
    }

    fun pause() { recorder?.pause() }

    fun resume() { recorder?.resume() }

    /** Finish the file and let the projection go. Returns false when nothing was recorded (stopped at once). */
    fun stop(): Boolean {
        if (stopped) return output.length() > 0
        stopped = true
        val finished = runCatching { recorder?.stop() }.isSuccess
        runCatching { recorder?.release() }
        display?.release()
        projection.unregisterCallback(callback)
        projection.stop()
        recorder = null
        display = null
        return finished && output.length() > 0
    }

    companion object {
        /** The whole screen in pixels: WindowMetrics from Android 11, the display's real metrics on Android 10 (API 29). */
        @Suppress("DEPRECATION")
        fun screenSize(context: Context): Pair<Int, Int> {
            val windows = context.getSystemService(WindowManager::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bounds = windows.maximumWindowMetrics.bounds
                return bounds.width() to bounds.height()
            }
            val metrics = android.util.DisplayMetrics()
            windows.defaultDisplay.getRealMetrics(metrics)
            return metrics.widthPixels to metrics.heightPixels
        }

        /** H.264 encoders want even sizes, and 1080p on the long side is plenty for a screen recording. */
        fun encoderSize(width: Int, height: Int, longSide: Int = 1920): Pair<Int, Int> {
            val longest = maxOf(width, height)
            // Whole-number arithmetic: a float scale can land a hair under the size it should be.
            val w = (if (longest > longSide) width.toLong() * longSide / longest else width.toLong()).toInt() and 1.inv()
            val h = (if (longest > longSide) height.toLong() * longSide / longest else height.toLong()).toInt() and 1.inv()
            return maxOf(w, 2) to maxOf(h, 2)
        }
    }
}
