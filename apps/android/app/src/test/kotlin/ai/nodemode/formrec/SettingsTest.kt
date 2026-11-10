package ai.nodemode.formrec

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SettingsTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun aPairingRoundTripsAndCanBeForgotten() {
        assertNull(Settings.pairing(context))
        val pairing = Pairing("192.168.1.20", 8771, "AA:BB", "__Host-formrec_device=abc", "Pixel")
        Settings.savePairing(context, pairing)
        assertEquals(pairing, Settings.pairing(context))
        Settings.savePairing(context, null)
        assertNull(Settings.pairing(context))
    }

    @Test
    fun theLastResultKeepsASuccessOrAnError() {
        val ok = UploadResult("Screen", "abc123", null, 5L)
        Settings.saveResult(context, ok)
        assertEquals(ok, Settings.lastResult(context))
        val failed = UploadResult("Screen", null, "refused", 6L)
        Settings.saveResult(context, failed)
        assertEquals(failed, Settings.lastResult(context))
    }
}
