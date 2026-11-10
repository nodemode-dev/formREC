package ai.nodemode.formrec

import org.junit.Assert.assertEquals
import org.junit.Test

class ScreenRecorderTest {
    @Test
    fun aPhoneScreenIsScaledToTheLongSideAndMadeEven() {
        // 1440 x 3120 (a typical flagship) fits 1920 on its long side: 886 x 1920.
        assertEquals(886 to 1920, ScreenRecorder.encoderSize(1440, 3120))
    }

    @Test
    fun aSmallScreenIsKeptAsItIsExceptForOddSizes() {
        assertEquals(720 to 1280, ScreenRecorder.encoderSize(720, 1280))
        assertEquals(720 to 1280, ScreenRecorder.encoderSize(721, 1281))
    }
}
