package ai.nodemode.formrec

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/**
 * Notifications are where the recording's controls live: they are drawn by the system, not by this app, so they are
 * never part of the recorded screen (a floating button drawn by an app is captured by MediaProjection like any other
 * window). Pause, resume and stop are actions on the ongoing notification.
 */
object Notifications {
    const val RECORDING_CHANNEL = "recording"
    const val UPLOAD_CHANNEL = "upload"
    const val RECORDING_ID = 21
    const val UPLOAD_ID = 22

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(RECORDING_CHANNEL, context.getString(R.string.channel_recording), NotificationManager.IMPORTANCE_LOW))
        manager.createNotificationChannel(NotificationChannel(UPLOAD_CHANNEL, context.getString(R.string.channel_upload), NotificationManager.IMPORTANCE_LOW))
    }

    private fun open(context: Context): PendingIntent =
        PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun action(context: Context, label: Int, name: String, code: Int): Notification.Action {
        val intent = Intent(context, CaptureService::class.java).setAction(name)
        val pending = PendingIntent.getService(context, code, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return Notification.Action.Builder(null, context.getString(label), pending).build()
    }

    /** The countdown, the recording and the paused recording share one notification that is updated in place. */
    fun recording(context: Context, state: CaptureState): Notification {
        val builder = Notification.Builder(context, RECORDING_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_record)
            .setContentIntent(open(context))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
        when (state) {
            is CaptureState.Countdown -> builder.setContentTitle("Recording starts in ${state.seconds}")
                .addAction(action(context, R.string.action_stop, CaptureService.ACTION_STOP, 3))
            CaptureState.Recording -> builder.setContentTitle("FormRec is recording your screen").setUsesChronometer(true)
                .addAction(action(context, R.string.action_pause, CaptureService.ACTION_PAUSE, 1))
                .addAction(action(context, R.string.action_stop, CaptureService.ACTION_STOP, 3))
            CaptureState.Paused -> builder.setContentTitle("Recording paused")
                .addAction(action(context, R.string.action_resume, CaptureService.ACTION_RESUME, 2))
                .addAction(action(context, R.string.action_stop, CaptureService.ACTION_STOP, 3))
            CaptureState.Idle -> builder.setContentTitle("FormRec")
        }
        return builder.build()
    }

    fun upload(context: Context, text: String): Notification =
        Notification.Builder(context, UPLOAD_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_record)
            .setContentTitle("FormRec")
            .setContentText(text)
            .setContentIntent(open(context))
            .setOngoing(true)
            .build()
}
