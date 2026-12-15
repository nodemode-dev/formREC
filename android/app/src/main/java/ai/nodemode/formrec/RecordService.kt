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
 * The screen take (CONTRACTS.md C5, MediaProjection): a foreground service of type mediaProjection, and microphone too
 * when the microphone is recorded, with its notification and a Stop action. The person's consent (the system's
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
    private var encoder: ScreenEncoder? = null
    private var take: Triple<String, String, Boolean>? = null
    private var track: java.io.File? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            START -> begin(intent)
            STOP -> finish()
        }
        return START_NOT_STICKY
    }

    private fun notice(mic: Boolean): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
            description = getString(R.string.channel_about)
        })
        val stop = PendingIntent.getService(this, 1, Intent(this, RecordService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_record)
            .setContentTitle(getString(R.string.recording_title))
            .setContentText(getString(if (mic) R.string.recording_mic else R.string.recording_plain))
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

    private fun begin(intent: Intent) {
        if (encoder != null) return
        val code = intent.getIntExtra(EXTRA_CODE, 0)
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(EXTRA_DATA)
        val mic = intent.getBooleanExtra(EXTRA_MIC, false)
        val title = intent.getStringExtra(EXTRA_TITLE)?.trim()?.take(120)?.ifEmpty { null } ?: "Screen recording"
        if (data == null) { failed("The screen recording was not allowed."); return }
        val types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or (if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        try {
            startForeground(NOTICE, notice(mic), types)
        } catch (e: Exception) {
            failed("Android did not let FormREC record in the background: ${e.message ?: e.javaClass.simpleName}")
            return
        }
        val made = runCatching { getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data) }.getOrNull()
        if (made == null) { failed("Android refused the screen recording. Start it again and choose Start now."); return }
        made.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { finish() }
        }, Handler(Looper.getMainLooper()))
        projection = made
        val library = (application as FormrecApp).library
        val (id, file) = library.reserve(title)
        val enc = ScreenEncoder(this, made, mic, file)
        try {
            enc.start()
        } catch (e: Exception) {
            runCatching { made.stop() }
            library.remove(id)
            failed("The screen could not be encoded: ${e.message ?: e.javaClass.simpleName}")
            return
        }
        encoder = enc
        track = file
        take = Triple(id, title, mic)
        set(JSONObject().put("state", "recording").put("id", id).put("title", title).put("mic", mic).put("startedAt", System.currentTimeMillis()))
    }

    private fun finish() {
        val enc = encoder ?: return
        val (id, title, mic) = take ?: return
        val file = track ?: return
        encoder = null
        take = null
        set(JSONObject().put("state", "saving").put("id", id))
        io.execute {
            val wrote = enc.stop()
            runCatching { projection?.stop() }
            projection = null
            val library = (application as FormrecApp).library
            val next = if (wrote) {
                runCatching { library.save(id, title, file, enc.durationMs, enc.size.width, enc.size.height, mic) }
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
        if (encoder != null) finish()
        super.onDestroy()
    }
}
