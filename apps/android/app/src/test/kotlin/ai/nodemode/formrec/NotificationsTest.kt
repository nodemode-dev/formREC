package ai.nodemode.formrec

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The recording's controls are notification actions: each one must start CaptureService with the right action. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationsTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun actionsOf(state: CaptureState): List<Pair<String, String?>> {
        val notification = Notifications.recording(context, state)
        return notification.actions.orEmpty().map { action ->
            val saved = shadowOf(action.actionIntent)
            assertTrue("a service intent", saved.isService)
            assertEquals(CaptureService::class.java.name, saved.savedIntent.component?.className)
            action.title.toString() to saved.savedIntent.action
        }
    }

    @Test
    fun recordingOffersPauseAndStop() {
        assertEquals(
            listOf("Pause" to CaptureService.ACTION_PAUSE, "Stop" to CaptureService.ACTION_STOP),
            actionsOf(CaptureState.Recording),
        )
    }

    @Test
    fun pausedOffersResumeAndStop() {
        assertEquals(
            listOf("Resume" to CaptureService.ACTION_RESUME, "Stop" to CaptureService.ACTION_STOP),
            actionsOf(CaptureState.Paused),
        )
    }

    @Test
    fun theCountdownCanStillBeStopped() {
        assertEquals(listOf("Stop" to CaptureService.ACTION_STOP), actionsOf(CaptureState.Countdown(3)))
        val title = Notifications.recording(context, CaptureState.Countdown(2)).extras.getCharSequence("android.title").toString()
        assertEquals("Recording starts in 2", title)
    }

    @Test
    fun actionsAreImmutableAndDistinctSoTheyCannotBeMixedUp() {
        val notification = Notifications.recording(context, CaptureState.Recording)
        for (action in notification.actions) {
            val shadow = shadowOf(action.actionIntent)
            assertTrue(shadow.flags and PendingIntent.FLAG_IMMUTABLE != 0)
        }
        val codes = notification.actions.map { shadowOf(it.actionIntent).requestCode }
        assertEquals(codes.size, codes.toSet().size)
    }

    @Test
    fun theNotificationIsOngoingAndOpensTheApp() {
        val notification = Notifications.recording(context, CaptureState.Recording)
        assertTrue(notification.flags and android.app.Notification.FLAG_ONGOING_EVENT != 0)
        val open = shadowOf(notification.contentIntent)
        assertTrue(open.isActivity)
        assertEquals(MainActivity::class.java.name, open.savedIntent.component?.className)
    }

    @Test
    fun channelsExistAndAreQuiet() {
        Notifications.ensureChannels(context)
        val manager = context.getSystemService(NotificationManager::class.java)
        for (id in listOf(Notifications.RECORDING_CHANNEL, Notifications.UPLOAD_CHANNEL)) {
            val channel = manager.getNotificationChannel(id)
            assertNotNull(id, channel)
            assertEquals(NotificationManager.IMPORTANCE_LOW, channel.importance)
        }
    }

    @Test
    fun theUploadNotificationCarriesItsText() {
        Notifications.ensureChannels(context)
        val notification = Notifications.upload(context, "Sending your recording to your computer")
        assertEquals("Sending your recording to your computer", notification.extras.getCharSequence("android.text").toString())
        assertEquals(Notifications.UPLOAD_CHANNEL, notification.channelId)
    }
}
