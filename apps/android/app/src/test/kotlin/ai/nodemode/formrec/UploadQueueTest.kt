package ai.nodemode.formrec

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The queue on the phone: order, persistence of progress, removal, and the WorkManager request that retries it. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class UploadQueueTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        File(context.filesDir, "uploads").deleteRecursively()
    }

    private fun entry(id: String, age: Long, remote: String? = null, next: Int = 0): UploadQueue.Entry {
        val file = File(context.filesDir, "recordings/$id.mp4").also { it.parentFile!!.mkdirs(); it.writeBytes(byteArrayOf(1, 2, 3)) }
        val saved = UploadQueue.Entry(id, "Take $id", file, remote, next)
        UploadQueue.save(context, saved)
        File(File(context.filesDir, "uploads"), "$id.json").setLastModified(age)
        return saved
    }

    @Test
    fun recordingsWaitOldestFirst() {
        entry("c", 3000)
        entry("a", 1000)
        entry("b", 2000)
        assertEquals(listOf("a", "b", "c"), UploadQueue.pending(context).map { it.id })
    }

    @Test
    fun progressSurvivesAReadBack() {
        val saved = entry("a", 1000, remote = "n0123456789abcdef01234567", next = 3)
        val read = UploadQueue.pending(context).single()
        assertEquals(saved, read)
        assertEquals(3, read.next)
        assertEquals("n0123456789abcdef01234567", read.remoteId)
    }

    @Test
    fun anEntryWithoutAnUploadHasNoRemoteId() {
        entry("a", 1000)
        assertNull(UploadQueue.pending(context).single().remoteId)
    }

    @Test
    fun aBrokenEntryFileIsSkippedNotFatal() {
        entry("a", 1000)
        File(File(context.filesDir, "uploads"), "broken.json").writeText("{not json")
        assertEquals(listOf("a"), UploadQueue.pending(context).map { it.id })
    }

    @Test
    fun removingForgetsTheEntryAndFreesTheFile() {
        val saved = entry("a", 1000)
        UploadQueue.remove(context, saved)
        assertTrue(UploadQueue.pending(context).isEmpty())
        assertFalse(saved.file.exists())
    }

    @Test
    fun enqueueSavesTheEntryAndAsksWorkManagerForAnUploadThatNeedsTheNetwork() {
        val file = File(context.filesDir, "recordings/x.mp4").also { it.parentFile!!.mkdirs(); it.writeBytes(byteArrayOf(0)) }
        UploadQueue.enqueue(context, file, "Android screen")
        val pending = UploadQueue.pending(context).single()
        assertEquals("Android screen", pending.title)
        assertEquals(file, pending.file)

        val infos = WorkManager.getInstance(context).getWorkInfosForUniqueWork("formrec-upload").get()
        assertEquals(1, infos.size)
        assertEquals(WorkInfo.State.ENQUEUED, infos.single().state)
        assertEquals(NetworkType.CONNECTED, infos.single().constraints.requiredNetworkType)
    }

    @Test
    fun chunksAreFourMebibytes() {
        assertEquals(4 * 1024 * 1024, UploadQueue.CHUNK_BYTES)
    }
}
