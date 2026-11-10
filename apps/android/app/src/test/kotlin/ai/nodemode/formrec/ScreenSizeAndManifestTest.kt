package ai.nodemode.formrec

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The screen's size is read on Android 10 (API 29, where WindowMetrics does not exist) and later; the manifest declares the service types. */
@RunWith(RobolectricTestRunner::class)
class ScreenSizeAndManifestTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    @Config(sdk = [29], qualifiers = "w360dp-h800dp-xhdpi")
    fun androidTenReadsTheDisplayMetrics() {
        val (width, height) = ScreenRecorder.screenSize(context)
        assertEquals(720 to 1600, width to height)
    }

    @Test
    @Config(sdk = [34])
    fun theCaptureServiceIsDeclaredWithTheProjectionAndMicrophoneTypesAndNotExported() {
        val info = context.packageManager.getServiceInfo(ComponentName(context, CaptureService::class.java), PackageManager.GET_META_DATA)
        assertTrue(!info.exported)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, info.foregroundServiceType)
    }

    @Test
    @Config(sdk = [34])
    fun theAppAsksForTheForegroundServicePermissionsItsTypesNeed() {
        val requested = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions.orEmpty().toSet()
        for (permission in listOf(
            "android.permission.INTERNET", "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION",
            "android.permission.FOREGROUND_SERVICE_MICROPHONE", "android.permission.FOREGROUND_SERVICE_DATA_SYNC", "android.permission.RECORD_AUDIO",
        )) assertTrue(permission, permission in requested)
    }
}
