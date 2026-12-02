package ai.nodemode.formrec

import android.content.Context
import android.content.pm.ServiceInfo
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import java.io.IOException
import java.io.RandomAccessFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Sends each queued recording to the computer: a new upload if none was started, then the file in 4 MiB slices in order
 * (asking the computer how many it holds first, so nothing is sent twice or skipped), then complete. A network failure
 * ends the attempt with retry(): WorkManager tries again with a growing wait once the network is back. A refusal that
 * cannot change (the code is no longer valid, the computer says no) is recorded for the person and the entry dropped.
 */
class UploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        Notifications.ensureChannels(applicationContext)
        setForeground(ForegroundInfo(Notifications.UPLOAD_ID, Notifications.upload(applicationContext, "Sending your recording to your computer"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC))
        val pairing = Settings.pairing(applicationContext)
        for (entry in UploadQueue.pending(applicationContext)) {
            if (pairing == null) {
                fail(entry, "FormREC is not paired with a computer. Pair it, then record again.")
                continue
            }
            try {
                send(FormRecClient(pairing), entry)
            } catch (e: FormRecException) {
                if (e.final) fail(entry, e.message ?: "The computer refused the recording.") else return@withContext Result.retry()
            } catch (e: IOException) {
                return@withContext Result.retry()
            }
        }
        Result.success()
    }

    private fun send(client: FormRecClient, first: UploadQueue.Entry) {
        var entry = first
        var next = 0
        var remote = entry.remoteId
        if (remote != null) {
            // Where is the computer? A 404 means it forgot the upload: start again from the first byte.
            next = try { client.nextChunk(remote) } catch (e: FormRecException) { if (e.status == 404) { remote = null; 0 } else throw e }
        }
        if (remote == null) {
            remote = client.createUpload("screen", entry.title)
            entry = entry.copy(remoteId = remote, next = 0)
            UploadQueue.save(applicationContext, entry)
        }
        val upload: String = checkNotNull(remote)
        RandomAccessFile(entry.file, "r").use { raf ->
            val total = raf.length()
            val buffer = ByteArray(UploadQueue.CHUNK_BYTES)
            while (next.toLong() * UploadQueue.CHUNK_BYTES < total) {
                val offset = next.toLong() * UploadQueue.CHUNK_BYTES
                val size = minOf(UploadQueue.CHUNK_BYTES.toLong(), total - offset).toInt()
                raf.seek(offset)
                raf.readFully(buffer, 0, size)
                next = when (val reply = client.sendChunk(upload, next, buffer.copyOf(size))) {
                    is ChunkReply.Accepted -> reply.next
                    is ChunkReply.Behind -> maxOf(next, reply.next)
                    is ChunkReply.Ahead -> reply.next
                    is ChunkReply.Retry -> throw IOException(reply.message)
                    is ChunkReply.Fatal -> throw FormRecException(400, reply.message, true)
                }
                entry = entry.copy(next = next)
                UploadQueue.save(applicationContext, entry)
            }
        }
        val (id, title) = client.complete(upload, entry.title)
        Settings.saveResult(applicationContext, UploadResult(title, id, null, System.currentTimeMillis()))
        UploadQueue.remove(applicationContext, entry)
    }

    private fun fail(entry: UploadQueue.Entry, message: String) {
        Settings.saveResult(applicationContext, UploadResult(entry.title, null, message, System.currentTimeMillis()))
        UploadQueue.remove(applicationContext, entry)
    }
}
