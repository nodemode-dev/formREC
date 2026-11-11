package ai.nodemode.formrec

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairingLinkTest {
    @Test
    fun qrLinkGivesAddressPortAndCode() {
        assertEquals(PairingLink("192.168.1.20", 8771, "123456"), PairingLink.parse("https://192.168.1.20:8771/phone/#pair=123456"))
    }

    @Test
    fun typedAddressUsesTheDefaultPortAndTheTypedCode() {
        assertEquals(PairingLink("studio.local", 8771, "123456"), PairingLink.parse("studio.local", "123 456"))
    }

    @Test
    fun refusesAMissingOrShortCodeAndPlainHttp() {
        assertNull(PairingLink.parse("https://192.168.1.20:8771/phone/"))
        assertNull(PairingLink.parse("https://192.168.1.20:8771/phone/#pair=12345"))
        assertNull(PairingLink.parse("http://192.168.1.20:8771/phone/#pair=123456"))
        assertNull(PairingLink.parse("   "))
    }
}
