package ai.nodemode.formrec

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * The library on Android, in the desktop's format (src/store/library.ts, src/model/recording.ts): one folder per
 * recording under <data>/recordings with its recording.json and its track files, so the window's library and player
 * read it as they read the desktop's. Folders are private to the app; writes go through a temporary file and a rename.
 */
class Library(context: Context) {
    val data: File = File(context.filesDir, "formrec").apply { mkdirs() }
    val root: File = File(data, "recordings").apply { mkdirs() }

    companion object {
        val ID = Regex("^[a-z0-9][a-z0-9-]{0,80}$")
        val MEDIA = Regex("^(video\\.webm|captions\\.vtt|chapters\\.vtt|track-[a-z0-9][a-z0-9-]{0,40}\\.(webm|mp4))$")
        private val random = SecureRandom()

        fun iso(now: Date = Date()): String = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            .apply { timeZone = TimeZone.getTimeZone("UTC") }.format(now)

        fun newId(title: String, now: Date = Date()): String {
            val slug = title.lowercase(Locale.US).replace(Regex("[^a-z0-9]+"), "-").trim('-').take(48).ifEmpty { "recording" }
            val hex = ByteArray(3).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
            return "$slug-${iso(now).substring(0, 10)}-$hex"
        }

        fun write(file: File, bytes: ByteArray) {
            file.parentFile?.mkdirs()
            val part = File(file.parentFile, ".${file.name}.part")
            part.writeBytes(bytes)
            if (!part.renameTo(file)) {
                part.delete()
                error("could not write ${file.name}")
            }
        }
    }

    fun folder(id: String): File? = if (ID.matches(id)) File(root, id) else null

    fun get(id: String): JSONObject? = runCatching {
        JSONObject(File(folder(id) ?: return null, "recording.json").readText())
    }.getOrNull()

    fun list(): JSONArray {
        val all = (root.listFiles() ?: emptyArray()).filter { it.isDirectory }.mapNotNull { get(it.name) }
        return JSONArray(all.sortedByDescending { it.optString("createdAt") })
    }

    fun media(id: String, name: String): File? {
        if (!MEDIA.matches(name)) return null
        val file = File(folder(id) ?: return null, name)
        return file.takeIf { it.isFile }
    }

    fun remove(id: String): Boolean {
        val dir = folder(id) ?: return false
        return dir.isDirectory && dir.deleteRecursively()
    }

    /** A folder for a new take: the encoder writes its track there, then [save] adds recording.json. */
    fun reserve(title: String): Pair<String, File> {
        val id = newId(title)
        val dir = File(root, id).apply { mkdirs() }
        return id to File(dir, "track-screen.mp4")
    }

    fun save(id: String, title: String, track: File, durationMs: Long, width: Int, height: Int, mic: Boolean): JSONObject {
        val trackJson = JSONObject()
            .put("id", "screen").put("kind", "screen").put("person", "You").put("host", true)
            .put("file", track.name).put("offsetMs", 0).put("durationMs", durationMs)
            .put("bytes", track.length()).put("complete", true)
        val rec = JSONObject()
            .put("formrec", 1).put("id", id).put("title", title)
            .put("summary", if (mic) "Recorded on Android: the screen and the microphone." else "Recorded on Android: the screen.")
            .put("source", "person").put("createdAt", iso()).put("mode", "screen").put("video", track.name)
            .put("tracks", JSONArray().put(trackJson)).put("pauses", JSONArray()).put("durationMs", durationMs)
            .put("chapters", JSONArray())
        if (width > 0 && height > 0) rec.put("viewport", JSONObject().put("width", width).put("height", height))
        write(File(track.parentFile, "recording.json"), (rec.toString(2) + "\n").toByteArray())
        return rec
    }

    /** A video another app handed over (VIEW or SEND, content: only) becomes a recording of its own. */
    fun adopt(title: String, file: File, mime: String): JSONObject {
        val id = newId(title)
        val dir = File(root, id).apply { mkdirs() }
        val ext = if (mime == "video/webm") "webm" else "mp4"
        val track = File(dir, "track-screen.$ext")
        if (!file.renameTo(track)) {
            file.copyTo(track, overwrite = true)
            file.delete()
        }
        return save(id, title, track, 0, 0, 0, false).also { rec ->
            rec.put("summary", "Opened on Android.")
            write(File(dir, "recording.json"), (rec.toString(2) + "\n").toByteArray())
        }
    }
}
