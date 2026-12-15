package ai.nodemode.formrec

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class EditRefused(message: String, val status: Int = 400) : Exception(message)

/**
 * The editor on Android: the window's own editor (web/src/edit-editor.ts) drives it through the desktop's /api/edit
 * shapes. It keeps edit.json beside the recording (versions of the main picture's segments, in the desktop's segment
 * form) and answers trim, delete, split, cut-source, move and remove. Export makes `edit-v[n]-[height]p.mp4`: when every
 * kept span of an MP4 starts on a key frame the samples are copied as they are (MediaExtractor and MediaMuxer), and
 * otherwise the picture is decoded and encoded again to H.264 (decoder output straight into the encoder's surface,
 * frames outside the spans dropped) and the sound to AAC, so a cut lands on the exact frame. The file is saved through
 * the save sheet like every other download.
 */
class Editor(private val library: Library) {
    private val jobs = ConcurrentHashMap<String, JSONObject>()
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "formrec-export").apply { isDaemon = true } }
    private val random = SecureRandom()

    companion object {
        private const val MIN_MS = 100L
        private const val TIMEOUT_US = 10_000L
        val UNSUPPORTED = "This edit needs FormREC's desktop app; on Android the editor trims, cuts, splits, moves and removes spans and exports MP4."
    }

    private data class Seg(val startMs: Long, val endMs: Long) {
        val len get() = endMs - startMs
        fun json(): JSONObject = JSONObject().put("source", "self").put("startMs", startMs).put("endMs", endMs)
    }

    private fun recording(id: String): Pair<JSONObject, File> {
        val rec = library.get(id) ?: throw EditRefused("There is no recording $id.", 404)
        return rec to library.folder(id)!!
    }

    private fun durationOf(rec: JSONObject, dir: File): Long {
        val stored = rec.optLong("durationMs")
        if (stored > 0) return stored
        val main = File(dir, rec.optString("video"))
        return runCatching {
            MediaExtractor().run {
                setDataSource(main.path)
                val d = (0 until trackCount).maxOf { getTrackFormat(it).let { f -> if (f.containsKey(MediaFormat.KEY_DURATION)) f.getLong(MediaFormat.KEY_DURATION) / 1000 else 0L } }
                release()
                d
            }
        }.getOrDefault(0L)
    }

    private fun state(dir: File): JSONObject = runCatching { JSONObject(File(dir, "edit.json").readText()) }.getOrDefault(JSONObject().put("current", 0).put("versions", JSONArray()))

    private fun segments(st: JSONObject, full: Long): List<Seg> {
        val current = st.optInt("current")
        val versions = st.optJSONArray("versions") ?: JSONArray()
        val v = (0 until versions.length()).mapNotNull { versions.optJSONObject(it) }.firstOrNull { it.optInt("n") == current } ?: return listOf(Seg(0, full))
        val arr = v.getJSONArray("segments")
        return (0 until arr.length()).map { arr.getJSONObject(it).let { s -> Seg(s.getLong("startMs"), s.getLong("endMs")) } }
    }

    fun info(id: String): JSONObject {
        val (rec, dir) = recording(id)
        val full = durationOf(rec, dir)
        val st = state(dir)
        val segs = segments(st, full)
        val versions = st.optJSONArray("versions") ?: JSONArray()
        val listed = JSONArray()
        for (i in 0 until versions.length()) versions.optJSONObject(i)?.let { listed.put(JSONObject().put("n", it.optInt("n")).put("createdAt", it.optString("createdAt")).put("label", it.optString("label")).put("editedMs", it.optLong("editedMs"))) }
        val outputs = JSONArray()
        (dir.listFiles() ?: emptyArray()).filter { Regex("^edit-v\\d+-\\d+p\\.mp4$").matches(it.name) }.sortedBy { it.name }
            .forEach { outputs.put(JSONObject().put("file", it.name).put("bytes", it.length())) }
        val tx = library.transcript(id)
        return JSONObject()
            .put("id", id).put("title", rec.optString("title")).put("mode", rec.optString("mode")).put("durationMs", full)
            .put("editedMs", segs.sumOf { it.len }).put("original", st.optInt("current") == 0).put("saved", true).put("current", st.optInt("current"))
            .put("state", JSONObject().put("segments", JSONArray(segs.map { it.json() }))
                .put("background", JSONObject().put("kind", "none").put("color", "#1d2433").put("color2", "#4b3a78").put("padding", 0.06))
                .put("music", JSONObject.NULL).put("noise", "off").put("captions", false).put("tts", JSONArray()))
            .put("versions", listed)
            .put("transcript", tx?.let { JSONObject().put("language", it.optString("language")).put("words", it.optJSONArray("words") ?: JSONArray()) } ?: JSONObject.NULL)
            .put("outputs", outputs).put("jobs", JSONArray(jobs.values.filter { it.optString("recording") == id }))
    }

    private fun splitAt(segs: List<Seg>, t: Long): List<Seg> {
        val out = mutableListOf<Seg>()
        var at = 0L
        for (s in segs) {
            val end = at + s.len
            if (t > at && t < end) {
                val cut = s.startMs + (t - at)
                out += Seg(s.startMs, cut)
                out += Seg(cut, s.endMs)
            } else out += s
            at = end
        }
        return out
    }

    private fun deleteRange(segs: List<Seg>, a: Long, b: Long): List<Seg> {
        val lo = minOf(a, b)
        val hi = maxOf(a, b)
        if (hi - lo < 1) throw EditRefused("Select a range to delete.")
        var at = 0L
        val out = mutableListOf<Seg>()
        for (s in splitAt(splitAt(segs, lo), hi)) {
            val mid = at + s.len / 2.0
            if (!(mid > lo && mid < hi)) out += s
            at += s.len
        }
        return check(out)
    }

    private fun check(segs: List<Seg>): List<Seg> {
        val kept = segs.filter { it.len > 0 }
        if (kept.isEmpty() || kept.sumOf { it.len } < MIN_MS) throw EditRefused("The edited recording would be empty.")
        return kept
    }

    fun apply(id: String, op: JSONObject): JSONObject {
        val (rec, dir) = recording(id)
        val full = durationOf(rec, dir)
        if (full <= 0) throw EditRefused("FormREC could not read this recording's length.")
        val st = state(dir)
        val segs = segments(st, full)
        val total = segs.sumOf { it.len }
        val ms = { k: String -> op.optDouble(k, -1.0).takeIf { it >= 0 }?.toLong() ?: throw EditRefused("$k is missing.") }
        val (next, label) = when (op.optString("op")) {
            "trim" -> {
                val lo = maxOf(0, minOf(ms("startMs"), ms("endMs")))
                val hi = minOf(total, maxOf(ms("startMs"), ms("endMs")))
                if (hi - lo < MIN_MS) throw EditRefused("The trimmed recording would be empty.")
                var out = segs
                if (hi < total) out = deleteRange(out, hi, total)
                if (lo > 0) out = deleteRange(out, 0, lo)
                check(out) to "Trimmed to ${lo / 1000.0} s - ${hi / 1000.0} s"
            }
            "delete" -> deleteRange(segs, ms("startMs"), ms("endMs")) to "Deleted ${ms("startMs") / 1000.0} s - ${ms("endMs") / 1000.0} s"
            "split" -> splitAt(segs, ms("atMs")) to "Split at ${ms("atMs") / 1000.0} s"
            "cut-source" -> {
                val ranges = op.optJSONArray("ranges") ?: throw EditRefused("ranges is missing.")
                val cuts = (0 until ranges.length()).map { ranges.getJSONObject(it).let { r -> r.getLong("startMs") to r.getLong("endMs") } }.sortedBy { it.first }
                val out = mutableListOf<Seg>()
                for (s in segs) {
                    var start = s.startMs
                    for ((a, b) in cuts) {
                        if (b <= start || a >= s.endMs) continue
                        if (a > start) out += Seg(start, a)
                        start = maxOf(start, b)
                    }
                    if (start < s.endMs) out += Seg(start, s.endMs)
                }
                check(out) to (op.optString("label").ifEmpty { "Cut ${cuts.size} spans" })
            }
            "move" -> {
                val from = op.optInt("index", -1)
                val to = op.optInt("to", -1)
                if (from !in segs.indices || to !in segs.indices) throw EditRefused("There is no such clip.")
                segs.toMutableList().apply { add(to, removeAt(from)) } to "Moved clip ${from + 1} to ${to + 1}"
            }
            "remove" -> {
                val i = op.optInt("index", -1)
                if (i !in segs.indices) throw EditRefused("There is no such clip.")
                check(segs.filterIndexed { n, _ -> n != i }) to "Removed clip ${i + 1}"
            }
            else -> throw EditRefused(UNSUPPORTED)
        }
        val versions = st.optJSONArray("versions") ?: JSONArray()
        val n = (0 until versions.length()).maxOfOrNull { versions.getJSONObject(it).optInt("n") }?.plus(1) ?: 1
        versions.put(JSONObject().put("n", n).put("createdAt", Library.iso()).put("label", label).put("editedMs", next.sumOf { it.len }).put("segments", JSONArray(next.map { it.json() })))
        Library.write(File(dir, "edit.json"), st.put("current", n).put("versions", versions).toString().toByteArray())
        return info(id)
    }

    fun revert(id: String, version: Int?): JSONObject {
        val (_, dir) = recording(id)
        val st = state(dir)
        val versions = st.optJSONArray("versions") ?: JSONArray()
        val want = version ?: 0
        if (want != 0 && (0 until versions.length()).none { versions.getJSONObject(it).optInt("n") == want }) throw EditRefused("There is no version $want.", 404)
        Library.write(File(dir, "edit.json"), st.put("current", want).toString().toByteArray())
        return info(id)
    }

    fun job(id: String): JSONObject? = jobs[id]

    /** Starts the export of the current version; the window follows the job and lists the file under Exports. */
    fun export(id: String, body: JSONObject): JSONObject {
        val format = body.optString("format", "mp4")
        if (format != "mp4") throw EditRefused("On Android the editor exports MP4; WebM, GIF and sound-only exports need FormREC's desktop app.")
        if (body.optBoolean("captions") || body.optBoolean("noiseFilter")) throw EditRefused("Burnt-in captions and the noise filter in an export need FormREC's desktop app; export without them here.")
        val (rec, dir) = recording(id)
        val full = durationOf(rec, dir)
        val st = state(dir)
        val segs = segments(st, full)
        val source = File(dir, rec.optString("video").ifEmpty { rec.optJSONArray("tracks")?.optJSONObject(0)?.optString("file").orEmpty() })
        if (!source.isFile) throw EditRefused("This recording has no picture to export.")
        val jobId = ByteArray(8).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val job = JSONObject().put("id", jobId).put("recording", id).put("state", "running").put("percent", 0).put("notes", JSONArray()).put("format", "mp4").put("version", st.optInt("current"))
        jobs[jobId] = job
        val height = body.optInt("height", 720)
        worker.execute {
            runCatching { render(source, segs, dir, st.optInt("current"), height) { p -> job.put("percent", p) } }
                .onSuccess { (file, how) -> job.put("state", "done").put("percent", 100).put("file", file.name).put("notes", JSONArray().put(how)) }
                .onFailure { job.put("state", "failed").put("error", "The export failed: ${it.message ?: it.javaClass.simpleName}") }
        }
        return job
    }

    private fun tracks(ex: MediaExtractor): Pair<Int, Int> {
        var v = -1
        var a = -1
        for (i in 0 until ex.trackCount) {
            val mime = ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME).orEmpty()
            if (v < 0 && mime.startsWith("video/")) v = i
            if (a < 0 && mime.startsWith("audio/")) a = i
        }
        return v to a
    }

    private fun render(source: File, segs: List<Seg>, dir: File, version: Int, wanted: Int, progress: (Int) -> Unit): Pair<File, String> {
        val probe = MediaExtractor().apply { setDataSource(source.path) }
        val (v, _) = tracks(probe)
        if (v < 0) { probe.release(); throw EditRefused("This recording has no picture to export.") }
        val vf = probe.getTrackFormat(v)
        val srcH = vf.getInteger(MediaFormat.KEY_HEIGHT)
        val aligned = source.name.endsWith(".mp4") && vf.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_VIDEO_AVC && wanted >= srcH && segs.all { s ->
            probe.selectTrack(v)
            probe.seekTo(s.startMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
            val at = probe.sampleTime
            probe.unselectTrack(v)
            at >= 0 && kotlin.math.abs(at - s.startMs * 1000) <= 1000
        }
        probe.release()
        if (aligned) {
            val out = File(dir, "edit-v$version-${srcH}p.mp4")
            copy(listOf(source to null), segs, out, progress)
            return out to "Every span starts on a key frame, so the samples were copied without encoding again."
        }
        val h = (minOf(wanted, srcH) / 2) * 2
        val out = File(dir, "edit-v$version-${h}p.mp4")
        val pictures = File(dir, ".export-video.mp4")
        val sound = File(dir, ".export-audio.mp4")
        try {
            encodeVideo(source, segs, pictures, h) { progress(it * 8 / 10) }
            val hasSound = encodeAudio(source, segs, sound)
            progress(90)
            copy(listOfNotNull(pictures to "video/", if (hasSound) sound to "audio/" else null), listOf(Seg(0, segs.sumOf { it.len })), out) { progress(90 + it / 10) }
        } finally {
            pictures.delete()
            sound.delete()
        }
        return out to "Encoded again to H.264 and AAC, so each cut lands on its exact frame."
    }

    /** Copies the samples inside each span from the sources' tracks into `out`, back to back. */
    private fun copy(sources: List<Pair<File, String?>>, segs: List<Seg>, out: File, progress: (Int) -> Unit) {
        val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        val readers = mutableListOf<Triple<MediaExtractor, Int, Int>>()
        try {
            for ((file, only) in sources) {
                val ex = MediaExtractor().apply { setDataSource(file.path) }
                for (i in 0 until ex.trackCount) {
                    val f = ex.getTrackFormat(i)
                    val mime = f.getString(MediaFormat.KEY_MIME).orEmpty()
                    if (!mime.startsWith("video/") && !mime.startsWith("audio/")) continue
                    if (only != null && !mime.startsWith(only)) continue
                    if (mime.startsWith("video/") && f.containsKey(MediaFormat.KEY_ROTATION)) muxer.setOrientationHint(f.getInteger(MediaFormat.KEY_ROTATION))
                    readers += Triple(MediaExtractor().apply { setDataSource(file.path) }, i, muxer.addTrack(f))
                }
                ex.release()
            }
            muxer.start()
            val buffer = ByteBuffer.allocate(4 * 1024 * 1024)
            val info = MediaCodec.BufferInfo()
            val total = segs.sumOf { it.len }.coerceAtLeast(1)
            var offset = 0L
            for (s in segs) {
                for ((ex, track, dst) in readers) {
                    ex.selectTrack(track)
                    ex.seekTo(s.startMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
                    var last = -1L
                    while (true) {
                        val t = ex.sampleTime
                        if (t < 0 || t >= s.endMs * 1000) break
                        val n = ex.readSampleData(buffer, 0)
                        if (n < 0) break
                        val pts = offset * 1000 + maxOf(0, t - s.startMs * 1000)
                        if (pts > last) {
                            info.set(0, n, pts, if (ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                            muxer.writeSampleData(dst, buffer, info)
                            last = pts
                        }
                        ex.advance()
                    }
                    ex.unselectTrack(track)
                }
                offset += s.len
                progress((offset * 100 / total).toInt())
            }
            muxer.stop()
        } finally {
            readers.forEach { runCatching { it.first.release() } }
            runCatching { muxer.release() }
        }
    }

    /** The picture inside the spans, decoded and encoded again; the decoder draws straight into the encoder's surface. */
    private fun encodeVideo(source: File, segs: List<Seg>, out: File, height: Int, progress: (Int) -> Unit) {
        val ex = MediaExtractor().apply { setDataSource(source.path) }
        val (v, _) = tracks(ex)
        val inFormat = ex.getTrackFormat(v)
        val sw = inFormat.getInteger(MediaFormat.KEY_WIDTH)
        val sh = inFormat.getInteger(MediaFormat.KEY_HEIGHT)
        val w = maxOf(2, (sw.toLong() * height / sh).toInt() / 2 * 2)
        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        encoder.configure(MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, maxOf(2_000_000, w * height * 4))
            setInteger(MediaFormat.KEY_FRAME_RATE, 30)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = encoder.createInputSurface()
        encoder.start()
        val decoder = MediaCodec.createDecoderByType(inFormat.getString(MediaFormat.KEY_MIME)!!)
        decoder.configure(inFormat, surface, null, 0)
        decoder.start()
        val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        if (inFormat.containsKey(MediaFormat.KEY_ROTATION)) muxer.setOrientationHint(inFormat.getInteger(MediaFormat.KEY_ROTATION))
        var track = -1
        var started = false
        val info = MediaCodec.BufferInfo()
        val drainEncoder = { end: Boolean ->
            while (true) {
                val i = encoder.dequeueOutputBuffer(info, if (end) TIMEOUT_US * 10 else 0)
                if (i == MediaCodec.INFO_TRY_AGAIN_LATER) { if (end) continue else break }
                if (i == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) { track = muxer.addTrack(encoder.outputFormat); muxer.start(); started = true; continue }
                if (i < 0) continue
                val buf = encoder.getOutputBuffer(i)
                if (buf != null && started && info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) muxer.writeSampleData(track, buf, info)
                encoder.releaseOutputBuffer(i, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
            }
        }
        try {
            ex.selectTrack(v)
            val total = segs.sumOf { it.len }.coerceAtLeast(1)
            var offset = 0L
            for (s in segs) {
                ex.seekTo(s.startMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
                var fed = false
                var done = false
                while (!done) {
                    if (!fed) {
                        val i = decoder.dequeueInputBuffer(TIMEOUT_US)
                        if (i >= 0) {
                            val t = ex.sampleTime
                            val n = if (t < 0 || t >= s.endMs * 1000) -1 else ex.readSampleData(decoder.getInputBuffer(i)!!, 0)
                            if (n < 0) {
                                decoder.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                fed = true
                            } else {
                                decoder.queueInputBuffer(i, 0, n, t, 0)
                                ex.advance()
                            }
                        }
                    }
                    val o = decoder.dequeueOutputBuffer(info, TIMEOUT_US)
                    if (o >= 0) {
                        val t = info.presentationTimeUs
                        val keep = info.size > 0 && t >= s.startMs * 1000 && t < s.endMs * 1000
                        if (keep) decoder.releaseOutputBuffer(o, (offset * 1000 + t - s.startMs * 1000) * 1000) else decoder.releaseOutputBuffer(o, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) done = true
                    }
                    drainEncoder(false)
                }
                decoder.flush()
                offset += s.len
                progress((offset * 100 / total).toInt())
            }
            encoder.signalEndOfInputStream()
            drainEncoder(true)
            if (started) muxer.stop()
        } finally {
            runCatching { decoder.stop() }
            runCatching { decoder.release() }
            runCatching { encoder.stop() }
            runCatching { encoder.release() }
            runCatching { muxer.release() }
            surface.release()
            ex.release()
        }
        if (!started) throw IllegalStateException("no picture came out of the encoder")
    }

    /** The sound inside the spans, decoded to PCM, cut to the sample and encoded again to AAC. False when there is no sound. */
    private fun encodeAudio(source: File, segs: List<Seg>, out: File): Boolean {
        val ex = MediaExtractor().apply { setDataSource(source.path) }
        val (_, a) = tracks(ex)
        if (a < 0) { ex.release(); return false }
        val inFormat = ex.getTrackFormat(a)
        val decoder = MediaCodec.createDecoderByType(inFormat.getString(MediaFormat.KEY_MIME)!!)
        decoder.configure(inFormat, null, null, 0)
        decoder.start()
        var encoder: MediaCodec? = null
        var rate = inFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var channels = inFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        var track = -1
        var started = false
        var written = 0L
        val info = MediaCodec.BufferInfo()
        val einfo = MediaCodec.BufferInfo()
        fun drain(end: Boolean) {
            val enc = encoder ?: return
            while (true) {
                val i = enc.dequeueOutputBuffer(einfo, if (end) TIMEOUT_US * 10 else 0)
                if (i == MediaCodec.INFO_TRY_AGAIN_LATER) { if (end) continue else return }
                if (i == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) { track = muxer.addTrack(enc.outputFormat); muxer.start(); started = true; continue }
                if (i < 0) continue
                val buf = enc.getOutputBuffer(i)
                if (buf != null && started && einfo.size > 0 && einfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) muxer.writeSampleData(track, buf, einfo)
                enc.releaseOutputBuffer(i, false)
                if (einfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
            }
        }
        fun feed(pcm: ByteArray, from: Int, count: Int) {
            var at = from
            val enc = encoder ?: MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC).also {
                it.configure(MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, channels).apply {
                    setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                    setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
                    setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65_536)
                }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                it.start()
                encoder = it
            }
            while (at < from + count) {
                val i = enc.dequeueInputBuffer(TIMEOUT_US)
                if (i < 0) { drain(false); continue }
                val buf = enc.getInputBuffer(i)!!
                buf.clear()
                val n = minOf(buf.remaining(), from + count - at)
                buf.put(pcm, at, n)
                enc.queueInputBuffer(i, 0, n, written * 1_000_000L / (rate.toLong() * channels * 2), 0)
                written += n
                at += n
                drain(false)
            }
        }
        try {
            ex.selectTrack(a)
            for (s in segs) {
                ex.seekTo(s.startMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
                var fed = false
                var done = false
                while (!done) {
                    if (!fed) {
                        val i = decoder.dequeueInputBuffer(TIMEOUT_US)
                        if (i >= 0) {
                            val t = ex.sampleTime
                            val n = if (t < 0 || t >= s.endMs * 1000) -1 else ex.readSampleData(decoder.getInputBuffer(i)!!, 0)
                            if (n < 0) { decoder.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); fed = true } else { decoder.queueInputBuffer(i, 0, n, t, 0); ex.advance() }
                        }
                    }
                    val o = decoder.dequeueOutputBuffer(info, TIMEOUT_US)
                    if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        rate = decoder.outputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        channels = decoder.outputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    } else if (o >= 0) {
                        val frame = channels * 2
                        val buf = decoder.getOutputBuffer(o)
                        if (buf != null && info.size > 0) {
                            val pcm = ByteArray(info.size)
                            buf.position(info.offset)
                            buf.get(pcm, 0, info.size)
                            val startUs = info.presentationTimeUs
                            val frames = info.size / frame
                            val first = (((s.startMs * 1000 - startUs).coerceAtLeast(0) * rate) / 1_000_000).toInt().coerceIn(0, frames)
                            val last = (((s.endMs * 1000 - startUs).coerceAtLeast(0) * rate) / 1_000_000).toInt().coerceIn(0, frames)
                            if (last > first) feed(pcm, first * frame, (last - first) * frame)
                        }
                        decoder.releaseOutputBuffer(o, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) done = true
                    }
                }
                decoder.flush()
            }
            val enc = encoder ?: return false
            while (true) {
                val i = enc.dequeueInputBuffer(TIMEOUT_US)
                if (i >= 0) { enc.queueInputBuffer(i, 0, 0, written * 1_000_000L / (rate.toLong() * channels * 2), MediaCodec.BUFFER_FLAG_END_OF_STREAM); break }
                drain(false)
            }
            drain(true)
            if (started) muxer.stop()
            return started
        } finally {
            runCatching { decoder.stop() }
            runCatching { decoder.release() }
            runCatching { encoder?.stop() }
            runCatching { encoder?.release() }
            runCatching { muxer.release() }
            ex.release()
        }
    }
}
