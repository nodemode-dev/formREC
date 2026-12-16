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
        val MEDIA = Regex("^(video\\.webm|captions\\.vtt|chapters\\.vtt|transcript\\.(txt|srt|vtt)|edit-v\\d{1,4}-\\d{2,4}p\\.mp4|track-[a-z0-9][a-z0-9-]{0,40}\\.(webm|mp4))$")

        private fun stamp(ms: Long, comma: Boolean): String {
            val text = "%02d:%02d:%02d.%03d".format(ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
            return if (comma) text.replace('.', ',') else text
        }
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

    /** A folder for a new take: the encoders write their tracks there (track-screen.mp4, track-camera.mp4), then [save] adds recording.json. */
    fun reserve(title: String): Pair<String, File> {
        val id = newId(title)
        return id to File(root, id).apply { mkdirs() }
    }

    /** One recorded file of a take: `kind` is screen or camera, as in the desktop's tracks. */
    data class Take(val file: File, val kind: String, val durationMs: Long)

    /**
     * recording.json for a take. The first track is the main picture; with a screen and the camera, the camera is the
     * host's camera track, which the player shows as the bubble over the screen, as it does for a desktop take.
     */
    fun save(id: String, title: String, takes: List<Take>, width: Int, height: Int, summary: String): JSONObject {
        val tracks = JSONArray()
        for (t in takes) tracks.put(JSONObject()
            .put("id", t.kind).put("kind", t.kind).put("person", "You").put("host", true)
            .put("file", t.file.name).put("offsetMs", 0).put("durationMs", t.durationMs)
            .put("bytes", t.file.length()).put("complete", true))
        val main = takes.first()
        val rec = JSONObject()
            .put("formrec", 1).put("id", id).put("title", title).put("summary", summary)
            .put("source", "person").put("createdAt", iso()).put("mode", if (main.kind == "camera") "camera" else "screen").put("video", main.file.name)
            .put("tracks", tracks).put("pauses", JSONArray()).put("durationMs", takes.maxOf { it.durationMs })
            .put("chapters", JSONArray())
        if (width > 0 && height > 0) rec.put("viewport", JSONObject().put("width", width).put("height", height))
        write(File(main.file.parentFile, "recording.json"), (rec.toString(2) + "\n").toByteArray())
        return rec
    }

    /** The recording's transcript in the desktop's shape (src/features/transcripts/schema.ts), or null. */
    fun transcript(id: String): JSONObject? = runCatching { JSONObject(File(folder(id) ?: return null, "transcript.json").readText()) }.getOrNull()

    /**
     * Keeps a transcript: one the window made on this device (it names its engine) or the person's correction of the
     * words (marked edited, the language and engine kept). Segments are rebuilt from the words when none are given.
     */
    fun saveTranscript(id: String, body: JSONObject): JSONObject? {
        val dir = folder(id)?.takeIf { it.isDirectory } ?: return null
        val words = body.optJSONArray("words") ?: throw IllegalArgumentException("A transcript needs its words.")
        val kept = transcript(id)
        val made = body.has("engine")
        val segments = body.optJSONArray("segments") ?: JSONArray().also { out ->
            var run = mutableListOf<JSONObject>()
            fun flush() {
                if (run.isEmpty()) return
                out.put(JSONObject().put("startMs", run.first().optLong("startMs")).put("endMs", run.last().optLong("endMs")).put("text", run.joinToString(" ") { it.optString("text") }))
                run = mutableListOf()
            }
            for (i in 0 until words.length()) {
                val w = words.optJSONObject(i) ?: continue
                run.add(w)
                if (Regex("[.!?]$").containsMatchIn(w.optString("text")) || run.size >= 14) flush()
            }
            flush()
        }
        val t = JSONObject()
            .put("language", body.optString("language").ifEmpty { kept?.optString("language").orEmpty().ifEmpty { "en" } })
            .put("engine", if (made) body.getString("engine").take(80) else kept?.optString("engine").orEmpty().ifEmpty { "corrected by hand" })
            .put("words", words).put("segments", segments).put("edited", !made)
        write(File(dir, "transcript.json"), t.toString().toByteArray())
        val segs = (0 until segments.length()).mapNotNull { segments.optJSONObject(it) }
        write(File(dir, "transcript.txt"), (segs.joinToString("\n") { it.optString("text") } + "\n").toByteArray())
        write(File(dir, "transcript.vtt"), ("WEBVTT\n\n" + segs.joinToString("\n") { "${stamp(it.optLong("startMs"), false)} --> ${stamp(it.optLong("endMs"), false)}\n${it.optString("text")}\n" }).toByteArray())
        write(File(dir, "transcript.srt"), segs.withIndex().joinToString("\n") { (i, s) -> "${i + 1}\n${stamp(s.optLong("startMs"), true)} --> ${stamp(s.optLong("endMs"), true)}\n${s.optString("text")}\n" }.toByteArray())
        return t
    }

    fun removeTranscript(id: String) {
        folder(id)?.let { dir -> listOf("json", "txt", "vtt", "srt").forEach { File(dir, "transcript.$it").delete() } }
    }

    /** The transcript's text, for Ask, cut to `max` characters. */
    fun transcriptText(id: String, max: Int): String {
        val words = transcript(id)?.optJSONArray("words") ?: return ""
        val out = StringBuilder()
        for (i in 0 until words.length()) {
            if (out.length >= max) break
            out.append(words.optJSONObject(i)?.optString("text").orEmpty()).append(' ')
        }
        return out.toString().trim().take(max)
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
        return save(id, title, listOf(Take(track, "screen", 0)), 0, 0, "Opened on Android.")
    }
}
