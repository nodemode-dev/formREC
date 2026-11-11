package ai.nodemode.formrec

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Recordings waiting to go to the computer, kept on the phone until the computer has made a recording of each: a small
 * JSON file per recording in filesDir/uploads/ (which file, which upload on the computer, how many chunks it holds).
 * WorkManager runs [UploadWorker] when there is a network and again after a failure, so a recording survives a dropped
 * connection, a closed app and a restart. https://developer.android.com/topic/libraries/architecture/workmanager
 */
object UploadQueue {
    /** The slice size: a finished MP4 is sent as consecutive 4 MiB slices (apps/mobile-api.md, 3). */
    const val CHUNK_BYTES = 4 * 1024 * 1024

    data class Entry(val id: String, val title: String, val file: File, val remoteId: String?, val next: Int)

    private fun folder(context: Context) = File(context.filesDir, "uploads").also { it.mkdirs() }

    fun enqueue(context: Context, file: File, title: String) {
        save(context, Entry(UUID.randomUUID().toString(), title, file, null, 0))
        schedule(context)
    }

    fun schedule(context: Context) {
        val request = OneTimeWorkRequestBuilder<UploadWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("formrec-upload", ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }

    fun pending(context: Context): List<Entry> =
        folder(context).listFiles { f -> f.extension == "json" }.orEmpty().sortedBy { it.lastModified() }.mapNotNull { read(it) }

    fun save(context: Context, entry: Entry) {
        val json = JSONObject().put("id", entry.id).put("title", entry.title).put("file", entry.file.absolutePath)
            .put("remoteId", entry.remoteId ?: "").put("next", entry.next)
        val target = File(folder(context), "${entry.id}.json")
        val temp = File(folder(context), "${entry.id}.tmp")
        temp.writeText(json.toString())
        temp.renameTo(target)
    }

    /** The computer has the recording (or the upload can never succeed): forget it and free the file. */
    fun remove(context: Context, entry: Entry) {
        File(folder(context), "${entry.id}.json").delete()
        entry.file.delete()
    }

    private fun read(file: File): Entry? = runCatching {
        val json = JSONObject(file.readText())
        Entry(json.getString("id"), json.getString("title"), File(json.getString("file")), json.optString("remoteId").ifEmpty { null }, json.getInt("next"))
    }.getOrNull()
}
