package ai.nodemode.formrec

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.ServiceCompat
import java.io.File
import java.text.DateFormat
import java.util.Date
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

sealed interface CaptureState {
    data object Idle : CaptureState
    data class Countdown(val seconds: Int) : CaptureState
    data object Recording : CaptureState
    data object Paused : CaptureState
}

/**
 * The foreground service that owns the screen capture. Android 14 requires a service of type mediaProjection that is
 * already in the foreground before the projection is made, so the order here is fixed: startForeground (type
 * mediaProjection, plus microphone when it is used), then getMediaProjection with the consent result the activity got
 * from createScreenCaptureIntent(), then a three-second countdown shown in the notification, then the recorder. The
 * consent result works once; every recording asks again.
 * https://developer.android.com/media/grow/media-projection
 * https://developer.android.com/develop/background-work/services/fgs/service-types#media-projection
 */
class CaptureService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private var recorder: ScreenRecorder? = null
    private var file: File? = null
    private var title = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> start(intent)
            ACTION_PAUSE -> pause()
            ACTION_RESUME -> resume()
            ACTION_STOP -> stop()
        }
        return START_NOT_STICKY
    }

    private fun start(intent: Intent) {
        if (recorder != null || mutableState.value != CaptureState.Idle) return
        val microphone = intent.getBooleanExtra(EXTRA_MICROPHONE, false) &&
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        Notifications.ensureChannels(this)
        var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        // The microphone service type exists from Android 11 (API 30); on Android 10 the permission alone governs it.
        if (microphone && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        set(CaptureState.Countdown(COUNTDOWN_SECONDS), type)

        @Suppress("DEPRECATION")
        val consent: Intent? = intent.getParcelableExtra(EXTRA_CONSENT)
        val projection = runCatching {
            getSystemService(MediaProjectionManager::class.java).getMediaProjection(intent.getIntExtra(EXTRA_RESULT_CODE, 0), consent!!)
        }.getOrNull()
        if (projection == null) return finishWithError("The screen could not be shared. Try again.")

        title = "Android screen, " + DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date())
        val target = File(filesDir, "recordings/${UUID.randomUUID()}.mp4").also { file = it }
        recorder = ScreenRecorder(this, projection, microphone, target) { main.post { stop() } }
        countdown(COUNTDOWN_SECONDS, type)
    }

    /** 3, 2, 1 in the notification, where the person can still stop, then the recording starts. */
    private fun countdown(left: Int, type: Int) {
        if (recorder == null) return
        if (left > 0) {
            set(CaptureState.Countdown(left), type)
            main.postDelayed({ countdown(left - 1, type) }, 1000)
            return
        }
        runCatching { recorder!!.start() }
            .onSuccess { set(CaptureState.Recording, type) }
            .onFailure { finishWithError("The recording could not start: ${it.message}") }
    }

    private fun pause() {
        if (mutableState.value != CaptureState.Recording) return
        recorder?.pause()
        set(CaptureState.Paused)
    }

    private fun resume() {
        if (mutableState.value != CaptureState.Paused) return
        recorder?.resume()
        set(CaptureState.Recording)
    }

    private fun stop() {
        main.removeCallbacksAndMessages(null)
        val current = recorder
        val target = file
        recorder = null
        file = null
        val recorded = current?.stop() == true
        set(CaptureState.Idle)
        stopForeground(STOP_FOREGROUND_REMOVE)
        if (recorded && target != null) UploadQueue.enqueue(this, target, title) else target?.delete()
        stopSelf()
    }

    private fun finishWithError(message: String) {
        Settings.saveResult(this, UploadResult(title.ifEmpty { "Screen recording" }, null, message, System.currentTimeMillis()))
        recorder = null
        file?.delete()
        set(CaptureState.Idle)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Publish the state and show it in the notification (starting the foreground the first time). */
    private fun set(state: CaptureState, type: Int? = null) {
        mutableState.value = state
        val notification = Notifications.recording(this, state)
        if (type != null) {
            ServiceCompat.startForeground(this, Notifications.RECORDING_ID, notification, type)
        } else {
            getSystemService(android.app.NotificationManager::class.java).notify(Notifications.RECORDING_ID, notification)
        }
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        if (recorder != null) {
            recorder?.stop()
            file?.let { UploadQueue.enqueue(this, it, title) }
        }
        mutableState.value = CaptureState.Idle
        super.onDestroy()
    }

    companion object {
        const val ACTION_START = "ai.nodemode.formrec.START"
        const val ACTION_PAUSE = "ai.nodemode.formrec.PAUSE"
        const val ACTION_RESUME = "ai.nodemode.formrec.RESUME"
        const val ACTION_STOP = "ai.nodemode.formrec.STOP"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_CONSENT = "consent"
        const val EXTRA_MICROPHONE = "microphone"
        const val COUNTDOWN_SECONDS = 3

        private val mutableState = MutableStateFlow<CaptureState>(CaptureState.Idle)

        /** What the screen shows: idle, counting down, recording, paused. */
        val state: StateFlow<CaptureState> = mutableState.asStateFlow()

        fun start(context: Context, resultCode: Int, consent: Intent, microphone: Boolean) {
            val intent = Intent(context, CaptureService::class.java).setAction(ACTION_START)
                .putExtra(EXTRA_RESULT_CODE, resultCode).putExtra(EXTRA_CONSENT, consent).putExtra(EXTRA_MICROPHONE, microphone)
            context.startForegroundService(intent)
        }
    }
}
