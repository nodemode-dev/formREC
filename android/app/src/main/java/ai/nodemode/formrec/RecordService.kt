package ai.nodemode.formrec

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * The take (CONTRACTS.md C5): the screen through MediaProjection and the camera through Camera2, in a foreground
 * service of type mediaProjection, camera and microphone as used, with its notification and a Stop action. The person's consent (the system's
 * MediaProjection screen) is asked by MainActivity for every take and handed here; it is never kept or reused.
 * Android 14 needs the service in the foreground before the projection is made, and a callback registered on it
 * before its virtual display.
 */
class RecordService : Service() {
    companion object {
        const val START = "ai.nodemode.formrec.record.START"
        const val STOP = "ai.nodemode.formrec.record.STOP"
        const val EXTRA_CODE = "code"
        const val EXTRA_DATA = "data"
        const val EXTRA_MIC = "mic"
        const val EXTRA_TITLE = "title"
        const val EXTRA_SCREEN = "screen"
        const val EXTRA_CAMERA = "camera"
        private const val CHANNEL = "formrec.recording"
        private const val NOTICE = 7

        private val main = Handler(Looper.getMainLooper())
        private val lock = Any()
        private var state = JSONObject().put("state", "idle")
        private val listeners = mutableListOf<(JSONObject) -> Unit>()

        fun state(): JSONObject = synchronized(lock) { JSONObject(state.toString()) }

        fun listen(listener: (JSONObject) -> Unit) { synchronized(lock) { listeners.add(listener) } }

        fun unlisten(listener: (JSONObject) -> Unit) { synchronized(lock) { listeners.remove(listener) } }

        internal fun set(next: JSONObject) {
            val calls = synchronized(lock) { state = next; listeners.toList() }
            main.post { calls.forEach { it(JSONObject(next.toString())) } }
        }

        fun stop(context: Context) {
            context.startService(Intent(context, RecordService::class.java).setAction(STOP))
        }
    }

    private val io = Executors.newSingleThreadExecutor()
    private var projection: MediaProjection? = null
    private var camera: CameraSource? = null
    private val encoders = mutableListOf<Pair<ScreenEncoder, Library.Take>>()
    private var take: Triple<String, String, Boolean>? = null
    private var summary = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            START -> begin(intent)
            STOP -> finish()
        }
        return START_NOT_STICKY
    }

    private fun notice(mic: Boolean, screen: Boolean, cam: Boolean): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
            description = getString(R.string.channel_about)
        })
        val stop = PendingIntent.getService(this, 1, Intent(this, RecordService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_record)
            .setContentTitle(getString(if (screen) R.string.recording_title else R.string.recording_title_camera))
            .setContentText(getString(when {
                screen && cam -> R.string.recording_screen_camera
                cam -> if (mic) R.string.recording_camera_mic else R.string.recording_camera_plain
                else -> if (mic) R.string.recording_mic else R.string.recording_plain
            }))
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.stop), stop).build())
            .build()
    }

    private fun failed(message: String) {
        set(JSONObject().put("state", "failed").put("error", message))
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * A take is the screen, the camera (front or back), or both: with both, the screen track carries the microphone
     * and the camera track becomes the bubble over it in the player. The service's foreground types are exactly the
     * sources in use: mediaProjection for the screen, camera, and microphone only when the microphone is recorded.
     */
    private fun begin(intent: Intent) {
        if (encoders.isNotEmpty()) return
        val code = intent.getIntExtra(EXTRA_CODE, 0)
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(EXTRA_DATA)
        val mic = intent.getBooleanExtra(EXTRA_MIC, false)
        val screen = intent.getBooleanExtra(EXTRA_SCREEN, true)
        val facing = intent.getStringExtra(EXTRA_CAMERA).orEmpty().takeIf { it == "front" || it == "back" }
        val title = intent.getStringExtra(EXTRA_TITLE)?.trim()?.take(120)?.ifEmpty { null } ?: if (screen) "Screen recording" else "Camera recording"
        if (!screen && facing == null) { failed("Choose the screen, a camera or both."); return }
        if (screen && data == null) { failed("The screen recording was not allowed."); return }
        val types = (if (screen) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0) or
            (if (facing != null) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0) or
            (if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        try {
            startForeground(NOTICE, notice(mic, screen, facing != null), types)
        } catch (e: Exception) {
            failed("Android did not let FormREC record in the background: ${e.message ?: e.javaClass.simpleName}")
            return
        }
        val library = (application as FormrecApp).library
        val (id, dir) = library.reserve(title)
        val stopAll = { message: String ->
            encoders.forEach { runCatching { it.first.stop() } }
            encoders.clear()
            runCatching { camera?.close() }
            camera = null
            runCatching { projection?.stop() }
            projection = null
            library.remove(id)
            failed(message)
        }
        try {
            if (screen) {
                val made = runCatching { getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data!!) }.getOrNull()
                if (made == null) { stopAll("Android refused the screen recording. Start it again and choose Start now."); return }
                made.registerCallback(object : MediaProjection.Callback() {
                    override fun onStop() { finish() }
                }, Handler(Looper.getMainLooper()))
                projection = made
                val file = java.io.File(dir, "track-screen.mp4")
                val enc = ScreenEncoder(this, made, mic, file)
                enc.start()
                encoders += enc to Library.Take(file, "screen", 0)
            }
            if (facing != null) {
                val cam = CameraSource(this, facing)
                camera = cam
                val file = java.io.File(dir, "track-camera.mp4")
                val enc = ScreenEncoder(this, null, mic && !screen, file, cam.size, cam.orientation) { surface ->
                    cam.open(surface) { why -> main.post { if (encoders.isNotEmpty()) { set(JSONObject().put("state", "recording").put("id", id).put("note", why)); finish() } } }
                }
                enc.start()
                encoders += enc to Library.Take(file, "camera", 0)
            }
        } catch (e: CameraSource.Missing) {
            stopAll(e.message ?: "The camera is not there.")
            return
        } catch (e: Exception) {
            stopAll("The take could not be encoded: ${e.message ?: e.javaClass.simpleName}")
            return
        }
        take = Triple(id, title, mic)
        summary = "Recorded on Android: " + listOfNotNull(if (screen) "the screen" else null, facing?.let { "the $it camera" }, if (mic) "the microphone" else null).joinToString(", ") + "."
        set(JSONObject().put("state", "recording").put("id", id).put("title", title).put("mic", mic).put("screen", screen).put("camera", facing ?: "").put("startedAt", System.currentTimeMillis()))
    }

    private fun finish() {
        if (encoders.isEmpty()) return
        val (id, title, _) = take ?: return
        val running = encoders.toList()
        val cam = camera
        encoders.clear()
        camera = null
        take = null
        set(JSONObject().put("state", "saving").put("id", id))
        io.execute {
            runCatching { cam?.close() }
            val done = running.mapNotNull { (enc, t) -> if (enc.stop()) t.copy(durationMs = enc.durationMs) to enc.size else { t.file.delete(); null } }
            runCatching { projection?.stop() }
            projection = null
            val library = (application as FormrecApp).library
            val next = if (done.isNotEmpty()) {
                val size = done.first().second
                runCatching { library.save(id, title, done.map { it.first }, size.width, size.height, summary) }
                    .fold({ JSONObject().put("state", "saved").put("id", id) }, { JSONObject().put("state", "failed").put("error", "The take could not be saved: ${it.message}") })
            } else {
                library.remove(id)
                JSONObject().put("state", "failed").put("error", "Nothing was recorded.")
            }
            set(next)
            main.post {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
    }

    override fun onDestroy() {
        if (encoders.isNotEmpty()) finish()
        super.onDestroy()
    }
}
