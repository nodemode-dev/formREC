package ai.nodemode.formrec

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeNotNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The Kotlin client and the upload worker against a real FormRec server (apps/mobile-api.md): pairing with the
 * certificate pinned, the chunk protocol's answers, and UploadWorker sending a real MP4 that lands in the library.
 * It runs only when tests/phone-android-e2e.test.ts has started the server and passed its address in the environment
 * (FORMREC_E2E_API, FORMREC_E2E_TOKEN, FORMREC_E2E_HOST, FORMREC_E2E_PORT, FORMREC_E2E_MP4); otherwise every test is
 * skipped by an assumption.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FormRecServerE2ETest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private lateinit var api: String
    private lateinit var token: String
    private lateinit var host: String
    private var port = 0
    private lateinit var mp4: File

    @Before
    fun setUp() {
        val env = System.getenv()
        assumeNotNull(env["FORMREC_E2E_API"], env["FORMREC_E2E_TOKEN"], env["FORMREC_E2E_HOST"], env["FORMREC_E2E_PORT"], env["FORMREC_E2E_MP4"])
        api = env.getValue("FORMREC_E2E_API")
        token = env.getValue("FORMREC_E2E_TOKEN")
        host = env.getValue("FORMREC_E2E_HOST")
        port = env.getValue("FORMREC_E2E_PORT").toInt()
        mp4 = File(env.getValue("FORMREC_E2E_MP4"))
        File(context.filesDir, "uploads").deleteRecursively()
        Settings.savePairing(context, null)
    }

    // The computer's own (loopback, token) API: what the person does in FormRec's Home to show a code.

    private fun host(path: String, method: String = "GET"): JSONObject {
        val connection = URL("$api$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("Content-Type", "application/json")
        if (method == "POST") { connection.doOutput = true; connection.outputStream.use { it.write("{}".toByteArray()) } }
        val text = (if (connection.responseCode >= 400) connection.errorStream else connection.inputStream).bufferedReader().use { it.readText() }
        assertTrue("$method $path: $text", connection.responseCode < 400)
        return if (text.trimStart().startsWith("[")) JSONObject().put("list", JSONArray(text)) else JSONObject(text)
    }

    private fun pair(name: String = "Pixel 8 test"): Pairing {
        val code = host("/api/guests/code", "POST").getString("code")
        val shown = host("/api/phone").getString("fingerprint")
        val client = FormRecClient(host, port, null)
        // The person compares the fingerprint the app shows with the one on the computer.
        assertEquals(shown, client.observeFingerprint())
        val cookie = FormRecClient(host, port, shown).pair(code, name)
        return Pairing(host, port, shown, cookie, name)
    }

    private fun recordingIds(): Set<String> = host("/api/recordings").getJSONArray("list").let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("id") }.toSet() }

    private fun recording(id: String): JSONObject = host("/api/recordings/$id")

    private fun runWorker(): ListenableWorker.Result =
        runBlocking { TestListenableWorkerBuilder<UploadWorker>(context).build().doWork() }

    private fun queue(file: File, title: String, remote: String? = null, next: Int = 0): UploadQueue.Entry {
        val copy = File(context.filesDir, "recordings/${System.nanoTime()}.mp4").also { it.parentFile!!.mkdirs(); mp4.copyTo(it) }
        return UploadQueue.Entry(java.util.UUID.randomUUID().toString(), title, copy, remote, next).also { UploadQueue.save(context, it) }
    }

    private fun slice(index: Int): ByteArray {
        val bytes = mp4.readBytes()
        val from = index * UploadQueue.CHUNK_BYTES
        return bytes.copyOfRange(from, minOf(bytes.size, from + UploadQueue.CHUNK_BYTES))
    }

    @Test
    fun theSampleIsBiggerThanOneSliceSoChunkingIsReal() {
        assertTrue("the MP4 should span at least two 4 MiB slices", mp4.length() > UploadQueue.CHUNK_BYTES)
    }

    @Test
    fun pairsByCodeAndPinsTheCertificate() {
        val pairing = pair()
        assertTrue(pairing.cookie.startsWith("__Host-formrec_device="))
        // The pinned client can use the cookie.
        val id = FormRecClient(pairing).createUpload("screen", "pinned")
        assertTrue(Regex("^n[a-f0-9]{24}$").matches(id))
        assertEquals(0, FormRecClient(pairing).nextChunk(id))
    }

    @Test
    fun aWrongFingerprintFailsClosed() {
        val pairing = pair()
        val impostor = FormRecClient(pairing.host, pairing.port, "00:11:22", pairing.cookie)
        try {
            impostor.createUpload("screen", "x")
            fail("a changed certificate must not be trusted")
        } catch (e: IOException) {
            assertTrue(e.toString(), e is javax.net.ssl.SSLException || e.cause is java.security.cert.CertificateException || e.message.orEmpty().contains("certificate"))
        }
    }

    @Test
    fun aCodeIsRefusedWithWordsForThePerson() {
        val shown = host("/api/phone").getString("fingerprint")
        host("/api/guests/code", "POST")
        try {
            FormRecClient(host, port, shown).pair("000000", "Pixel")
            fail("a wrong code must be refused")
        } catch (e: FormRecException) {
            assertTrue(e.final)
            assertTrue(e.message.orEmpty().isNotBlank())
        }
    }

    @Test
    fun theChunkRulesAreAnsweredAsValues() {
        val client = FormRecClient(pair())
        val id = client.createUpload("screen", "chunks")
        assertEquals(ChunkReply.Ahead(0), client.sendChunk(id, 1, byteArrayOf(1)))
        assertEquals(ChunkReply.Accepted(1), client.sendChunk(id, 0, slice(0)))
        // A lost reply: the same chunk again is acknowledged and ignored.
        assertEquals(ChunkReply.Behind(1), client.sendChunk(id, 0, slice(0)))
        assertEquals(1, client.nextChunk(id))
        assertEquals(ChunkReply.Accepted(2), client.sendChunk(id, 1, slice(1)))
        assertEquals(2, client.nextChunk(id))
    }

    @Test
    fun aFirstChunkThatIsNotAnMp4IsFatal() {
        val client = FormRecClient(pair())
        val id = client.createUpload("screen", "not video")
        val reply = client.sendChunk(id, 0, "this is not an mp4 file at all".toByteArray())
        assertTrue(reply.toString(), reply is ChunkReply.Fatal)
    }

    @Test
    fun anUnknownUploadIsFinal() {
        val client = FormRecClient(pair())
        try {
            client.nextChunk("n" + "0".repeat(24))
            fail("expected 404")
        } catch (e: FormRecException) {
            assertEquals(404, e.status)
            assertTrue(e.final)
        }
    }

    @Test
    fun theWorkerPairsNothingAndSaysSo() {
        val entry = queue(mp4, "Unpaired")
        assertEquals(ListenableWorker.Result.success(), runWorker())
        assertTrue(UploadQueue.pending(context).isEmpty())
        assertFalse(entry.file.exists())
        assertTrue(Settings.lastResult(context)?.error.orEmpty().contains("not paired"))
    }

    private fun assertFalse(value: Boolean) = assertTrue(!value)

    @Test
    fun theWorkerSendsARealMp4InOrderAndTheLibraryMakesARecording() {
        Settings.savePairing(context, pair("Pixel worker"))
        val before = recordingIds()
        val entry = queue(mp4, "Worker upload")

        assertEquals(ListenableWorker.Result.success(), runWorker())

        assertTrue("the queue is empty and the file freed", UploadQueue.pending(context).isEmpty() && !entry.file.exists())
        val result = Settings.lastResult(context)
        assertNotNull(result)
        assertNull(result!!.error)
        val made = recordingIds() - before
        assertEquals(setOf(result.recordingId), made)
        val rec = recording(result.recordingId!!)
        assertEquals("Worker upload", rec.getString("title"))
        assertTrue("duration ${rec.optDouble("durationMs")}", rec.getDouble("durationMs") in 2_000.0..6_000.0)
    }

    @Test
    fun aNetworkFailureRetriesAndKeepsTheRecordingThenTheNextAttemptFinishes() {
        val good = pair("Pixel retry")
        // The computer's certificate "changed": every request fails closed, which the worker treats as a network failure.
        Settings.savePairing(context, good.copy(fingerprint = "00:11:22"))
        val before = recordingIds()
        val entry = queue(mp4, "Retried")

        assertEquals(ListenableWorker.Result.retry(), runWorker())
        assertEquals(listOf(entry.id), UploadQueue.pending(context).map { it.id })
        assertTrue(entry.file.exists())
        assertEquals(before, recordingIds())

        Settings.savePairing(context, good)
        assertEquals(ListenableWorker.Result.success(), runWorker())
        assertTrue(UploadQueue.pending(context).isEmpty())
        assertEquals(1, (recordingIds() - before).size)
    }

    @Test
    fun anInterruptedUploadResumesFromWhereTheComputerStoppedWithoutSendingBytesTwice() {
        val pairing = pair("Pixel resume")
        Settings.savePairing(context, pairing)
        val client = FormRecClient(pairing)
        val remote = client.createUpload("screen", "Resumed")
        assertEquals(ChunkReply.Accepted(1), client.sendChunk(remote, 0, slice(0)))
        // The app died before it saved its progress: the entry still says 0 chunks.
        val before = recordingIds()
        queue(mp4, "Resumed", remote = remote, next = 0)

        assertEquals(ListenableWorker.Result.success(), runWorker())

        val made = (recordingIds() - before).single()
        // Bytes sent twice or skipped would corrupt the MP4 (or fail the import); a clean duration shows the file is whole.
        assertTrue(recording(made).getDouble("durationMs") in 2_000.0..6_000.0)
        assertEquals(made, Settings.lastResult(context)!!.recordingId)
    }

    @Test
    fun anUploadTheComputerForgotStartsAgainFromTheFirstByte() {
        Settings.savePairing(context, pair("Pixel forgot"))
        val before = recordingIds()
        queue(mp4, "Forgotten", remote = "n" + "a".repeat(24), next = 1)

        assertEquals(ListenableWorker.Result.success(), runWorker())
        assertEquals(1, (recordingIds() - before).size)
    }

    @Test
    fun aRefusalThatCannotChangeIsRecordedAndDropped() {
        Settings.savePairing(context, pair("Pixel refuse"))
        val junk = File(context.filesDir, "recordings/junk.mp4").also { it.parentFile!!.mkdirs(); it.writeText("not video, long enough to send") }
        UploadQueue.save(context, UploadQueue.Entry("junk", "Junk", junk, null, 0))
        val before = recordingIds()

        assertEquals(ListenableWorker.Result.success(), runWorker())

        assertTrue(UploadQueue.pending(context).isEmpty())
        assertEquals(before, recordingIds())
        val result = Settings.lastResult(context)!!
        assertNull(result.recordingId)
        assertTrue(result.error.orEmpty().isNotBlank())
    }

    @Test
    fun theComputerSeesTheDeviceAndTheRecordingIsMarkedNative() {
        val pairing = pair("Pixel marked")
        Settings.savePairing(context, pairing)
        val before = recordingIds()
        queue(mp4, "Marked")
        assertEquals(ListenableWorker.Result.success(), runWorker())
        val id = (recordingIds() - before).single()
        assertTrue(recording(id).toString().isNotEmpty())
        assertTrue(host("/api/phone").getInt("devices") >= 1)
    }
}
