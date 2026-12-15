package ai.nodemode.formrec

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.MediaCodec
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import java.util.concurrent.Executor

/**
 * The front or back camera for a take, through Camera2: it picks the camera facing that way, a recording size no
 * larger than 1280 on its long side that MediaCodec can take, and draws into the encoder's input surface with a
 * TEMPLATE_RECORD repeating request. The sensor's orientation is handed to the muxer as the file's rotation.
 */
class CameraSource(context: Context, facing: String) {
    class Missing(message: String) : Exception(message)

    private val manager = context.getSystemService(CameraManager::class.java)
    val id: String
    val size: ScreenEncoder.Size
    val orientation: Int
    private val thread = HandlerThread("formrec-camera").apply { start() }
    private val handler = Handler(thread.looper)
    private val executor = Executor { handler.post(it) }
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null

    init {
        val want = if (facing == "front") CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
        val found = manager.cameraIdList.firstOrNull { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == want }
        if (found == null) {
            thread.quitSafely()
            throw Missing(if (facing == "front") "This device has no front camera." else "This device has no back camera.")
        }
        id = found
        val chars = manager.getCameraCharacteristics(found)
        val sizes = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(MediaCodec::class.java).orEmpty()
        val pick = sizes.filter { maxOf(it.width, it.height) <= 1280 && it.width % 2 == 0 && it.height % 2 == 0 }.maxByOrNull { it.width * it.height }
            ?: sizes.minByOrNull { it.width * it.height }
        if (pick == null) {
            thread.quitSafely()
            throw Missing("The camera offers no size FormREC can record.")
        }
        size = ScreenEncoder.Size(pick.width, pick.height)
        orientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
    }

    /** Opens the camera and starts drawing into `surface`; `failed` says why when it cannot. */
    @SuppressLint("MissingPermission")
    fun open(surface: Surface, failed: (String) -> Unit) {
        manager.openCamera(id, executor, object : CameraDevice.StateCallback() {
            override fun onOpened(camera: CameraDevice) {
                device = camera
                val config = SessionConfiguration(SessionConfiguration.SESSION_REGULAR, listOf(OutputConfiguration(surface)), executor, object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(s: CameraCaptureSession) {
                        session = s
                        runCatching {
                            val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply { addTarget(surface) }.build()
                            s.setRepeatingRequest(request, null, handler)
                        }.onFailure { failed("The camera did not start: ${it.message ?: it.javaClass.simpleName}") }
                    }

                    override fun onConfigureFailed(s: CameraCaptureSession) = failed("The camera could not record at ${size.width} x ${size.height}.")
                })
                runCatching { camera.createCaptureSession(config) }.onFailure { failed("The camera did not start: ${it.message ?: it.javaClass.simpleName}") }
            }

            override fun onDisconnected(camera: CameraDevice) {
                camera.close()
                device = null
            }

            override fun onError(camera: CameraDevice, error: Int) {
                camera.close()
                device = null
                failed(if (error == ERROR_CAMERA_IN_USE || error == ERROR_MAX_CAMERAS_IN_USE) "Another app is using the camera." else "The camera stopped (error $error).")
            }
        })
    }

    fun close() {
        runCatching { session?.stopRepeating() }
        runCatching { session?.close() }
        runCatching { device?.close() }
        session = null
        device = null
        thread.quitSafely()
    }
}
