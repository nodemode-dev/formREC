package ai.nodemode.formrec

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * FormREC's engine on Android. The desktop engine is Node, which an Android app cannot run, so this small server in
 * the app takes its place for what the window does on a tablet or phone: it serves the window (the desktop's own web
 * client, staged into the APK's assets) on 127.0.0.1, and answers the routes that window uses here: the library, a
 * recording's media with ranges, screen takes (RecordService), the providers and Ask (Providers, keys in FormSecrets),
 * the agent dock's Termux and Ollama entries, and the save sheet's staging. Every /api route needs the run's token, and
 * only this device's loopback host names are answered.
 */
class Engine(private val context: Context) {
    data class Address(val origin: String, val token: String)

    private val worker = Executors.newSingleThreadExecutor { task -> Thread(task, "formrec-engine").apply { isDaemon = true } }
    private val pool = Executors.newFixedThreadPool(8) { task -> Thread(task, "formrec-http").apply { isDaemon = true } }
    private val main = Handler(Looper.getMainLooper())
    private val waiting = mutableListOf<(Result<Address>) -> Unit>()
    private var outcome: Result<Address>? = null
    private var starting = false
    private var server: ServerSocket? = null
    private lateinit var token: String
    private var port = 0
    private lateinit var providers: Providers
    private val editor by lazy { Editor(library) }
    private val library get() = (context.applicationContext as FormrecApp).library

    companion object {
        private const val JSON_LIMIT = 256 * 1024
        private const val TRANSCRIPT_LIMIT = 24 * 1024 * 1024
        private const val STAGE_LIMIT = 4L * 1024 * 1024 * 1024
        private val SAFE_PATH = Regex("^/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$")
        private val TYPES = mapOf(
            "html" to "text/html; charset=utf-8", "js" to "text/javascript; charset=utf-8", "mjs" to "text/javascript; charset=utf-8",
            "css" to "text/css; charset=utf-8", "json" to "application/json; charset=utf-8", "png" to "image/png", "svg" to "image/svg+xml",
            "wasm" to "application/wasm", "webm" to "video/webm", "mp4" to "video/mp4", "vtt" to "text/vtt; charset=utf-8", "txt" to "text/plain; charset=utf-8",
        )
        fun type(name: String): String = TYPES[name.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"
    }

    private class Request(val method: String, val path: String, val query: Map<String, String>, val headers: Map<String, String>, val input: InputStream) {
        val length: Long = headers["content-length"]?.toLongOrNull() ?: 0
    }

    private class Reply(val status: Int, val type: String, val body: ByteArray = ByteArray(0), val file: File? = null, val asset: String? = null, val extra: Map<String, String> = emptyMap())

    private fun json(status: Int, value: Any): Reply = Reply(status, "application/json; charset=utf-8", value.toString().toByteArray())
    private fun error(status: Int, message: String): Reply = json(status, JSONObject().put("error", message))

    fun whenReady(done: (Result<Address>) -> Unit) {
        outcome?.let { done(it); return }
        waiting.add(done)
        if (starting) return
        starting = true
        worker.execute {
            val result = runCatching { start() }
            if (result.isFailure) EngineProvider.clear()
            main.post {
                outcome = result
                starting = false
                val calls = waiting.toList()
                waiting.clear()
                calls.forEach { it(result) }
            }
        }
    }

    private fun start(): Address {
        val key = FormSecretKey.load(context, "formrec-secrets")
        val secrets = try { FormSecrets("formrec", library.data, key) } finally { key.fill(0) }
        providers = Providers(library.data, secrets, library)
        token = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        server = socket
        port = socket.localPort
        Thread({ accept(socket) }, "formrec-accept").apply { isDaemon = true }.start()
        val origin = "http://127.0.0.1:$port"
        EngineProvider.publish(origin, token, "")
        return Address(origin, token)
    }

    fun stop() {
        EngineProvider.clear()
        runCatching { server?.close() }
        server = null
    }

    private fun accept(socket: ServerSocket) {
        try {
            while (!socket.isClosed) {
                val client = socket.accept()
                pool.execute { serve(client) }
            }
        } catch (_: Exception) {
            EngineProvider.clear()
        }
    }

    private fun serve(client: Socket) {
        client.use { s ->
            runCatching {
                s.soTimeout = 30_000
                val input = BufferedInputStream(s.getInputStream())
                val req = read(input) ?: return
                val reply = try { route(req) } catch (e: SecretsError) { error(500, e.message ?: "The key store cannot be used.") } catch (e: ProviderError) { error(e.status, e.message ?: "The provider failed.") } catch (e: EditRefused) { error(e.status, e.message ?: "The edit was refused.") } catch (e: Exception) { error(500, e.message ?: e.javaClass.simpleName) }
                write(s.getOutputStream(), req, reply)
            }
        }
    }

    private fun line(input: InputStream): String? {
        val out = StringBuilder()
        while (true) {
            val c = input.read()
            if (c < 0) return if (out.isEmpty()) null else out.toString()
            if (c == '\n'.code) return out.toString().trimEnd('\r')
            if (out.length > 8192) return null
            out.append(c.toChar())
        }
    }

    private fun read(input: InputStream): Request? {
        val first = line(input) ?: return null
        val parts = first.split(' ')
        if (parts.size < 3) return null
        val headers = mutableMapOf<String, String>()
        while (true) {
            val h = line(input) ?: return null
            if (h.isEmpty()) break
            val i = h.indexOf(':')
            if (i > 0) headers[h.substring(0, i).trim().lowercase()] = h.substring(i + 1).trim()
            if (headers.size > 100) return null
        }
        val target = parts[1]
        val path = target.substringBefore('?')
        val query = target.substringAfter('?', "").split('&').filter { it.isNotEmpty() }.associate {
            URLDecoder.decode(it.substringBefore('='), "UTF-8") to URLDecoder.decode(it.substringAfter('=', ""), "UTF-8")
        }
        return Request(parts[0].uppercase(), path, query, headers, input)
    }

    private fun body(req: Request, limit: Int = JSON_LIMIT): JSONObject {
        if (req.length > limit) throw IllegalArgumentException("The request is too large.")
        val bytes = ByteArray(req.length.toInt())
        var got = 0
        while (got < bytes.size) {
            val n = req.input.read(bytes, got, bytes.size - got)
            if (n < 0) break
            got += n
        }
        return if (got == 0) JSONObject() else JSONObject(String(bytes, 0, got, Charsets.UTF_8))
    }

    private fun authorized(req: Request): Boolean {
        val bearer = req.headers["authorization"]?.removePrefix("Bearer ")?.trim()
        val given = bearer ?: req.query["token"] ?: return false
        return given.length == token.length && given.zip(token).fold(0) { acc, (a, b) -> acc or (a.code xor b.code) } == 0
    }

    private fun route(req: Request): Reply {
        val host = req.headers["host"].orEmpty()
        if (host != "127.0.0.1:$port" && host != "localhost:$port") return error(421, "This engine answers only this device.")
        if (!req.path.startsWith("/api/")) return static(req)
        if (!authorized(req)) return error(401, "The run's token is missing.")
        val parts = req.path.removePrefix("/api/").split('/').filter { it.isNotEmpty() }.map { URLDecoder.decode(it, "UTF-8") }
        val m = req.method
        return when {
            m == "GET" && parts == listOf("info") -> json(200, JSONObject().put("version", BuildConfig.VERSION_NAME).put("dataDir", library.data.path).put("android", true))
            m == "GET" && parts == listOf("notices") -> Reply(200, "text/plain; charset=utf-8", asset = "THIRD-PARTY-NOTICES.txt")
            m == "POST" && parts == listOf("window", "claim") -> json(200, JSONObject().put("key", random()).put("pageKey", random()))
            m == "GET" && parts == listOf("recordings") -> json(200, library.list())
            parts.size == 2 && parts[0] == "recordings" -> when (m) {
                "GET" -> library.get(parts[1])?.let { json(200, it) } ?: error(404, "There is no recording ${parts[1]}.")
                "DELETE" -> if (library.remove(parts[1])) json(200, JSONObject().put("ok", true)) else error(404, "There is no recording ${parts[1]}.")
                else -> error(405, "Not here.")
            }
            m == "GET" && parts.size == 3 && parts[0] == "recordings" -> library.media(parts[1], parts[2])?.let { Reply(200, type(it.name), file = it) } ?: error(404, "There is no such file.")
            m == "GET" && parts == listOf("android", "record") -> json(200, RecordService.state())
            m == "POST" && parts == listOf("android", "record", "stop") -> { RecordService.stop(context); json(200, RecordService.state()) }
            m == "GET" && parts == listOf("android", "agents") -> json(200, agents())
            m == "POST" && parts == listOf("android", "agents", "start") -> json(200, JSONObject().put("started", Termux.start(context, body(req).optString("id"))))
            m == "POST" && parts == listOf("android", "stage") -> stage(req)
            m == "POST" && parts == listOf("android", "upload") -> upload(req)
            parts.size in 2..3 && parts[0] == "effects" && parts[1] != "-" -> effects(req, parts)
            parts.size >= 2 && parts[0] == "edit" -> edit(req, m, parts)
            m == "GET" && parts == listOf("ai", "settings") -> json(200, providers.settings())
            m == "PUT" && parts == listOf("ai", "settings") -> json(200, providers.put(body(req)))
            m == "GET" && parts == listOf("ai", "models") -> json(200, providers.models(req.query["id"]))
            m == "POST" && parts == listOf("ai", "ask") -> json(200, providers.ask(body(req).optString("question")))
            parts.size == 2 && parts[0] == "transcripts" && parts[1] != "status" && parts[1] != "search" -> when (m) {
                "GET" -> json(200, JSONObject().put("transcript", library.transcript(parts[1]) ?: JSONObject.NULL).put("job", JSONObject.NULL).put("hidden", false))
                "PUT" -> library.saveTranscript(parts[1], body(req, TRANSCRIPT_LIMIT))?.let { json(200, it) } ?: error(404, "There is no recording ${parts[1]}.")
                "DELETE" -> { library.removeTranscript(parts[1]); json(200, JSONObject().put("ok", true)) }
                else -> error(405, "Not here.")
            }
            m == "GET" && parts.size == 3 && parts[0] == "transcripts" && parts[2] == "job" -> json(200, JSONObject.NULL)
            else -> error(404, "This is not on Android: FormREC's desktop app has it.")
        }
    }

    private fun random(): String = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    private fun static(req: Request): Reply {
        if (req.method != "GET" && req.method != "HEAD") return error(405, "Not here.")
        val path = when (req.path) {
            "/" -> "/index.html"
            "/rnnoise.wasm" -> "/vendor/rnnoise/rnnoise.wasm"
            else -> req.path
        }
        if (!SAFE_PATH.matches(path)) return error(404, "not found")
        val name = "web$path"
        val found = runCatching { context.assets.open(name).close(); true }.getOrDefault(false)
        if (!found) return error(404, "not found")
        val headers = if (path.endsWith(".html")) mapOf("Cache-Control" to "no-store", "Content-Security-Policy" to "frame-ancestors 'none'") else mapOf("Cache-Control" to "no-cache")
        return Reply(200, type(path), asset = name, extra = headers)
    }

    /** What the dock lists on Android: the Termux agents that answered, and Ollama when a server answers at its address. */
    private fun agents(): JSONObject {
        val latch = CountDownLatch(1)
        var state: Termux.State? = null
        Termux.probe(context) { state = it; latch.countDown() }
        latch.await(10, TimeUnit.SECONDS)
        val base = providers.settings().getJSONObject("providers").getJSONArray("list").let { list ->
            (0 until list.length()).map { list.getJSONObject(it) }.first { it.getString("id") == "ollama" }.getString("base_url")
        }.trimEnd('/').removeSuffix("/v1")
        val answers = runCatching {
            val conn = (URL("$base/api/tags").openConnection() as HttpURLConnection).apply { connectTimeout = 1500; readTimeout = 1500; instanceFollowRedirects = false }
            try { conn.responseCode == 200 } finally { conn.disconnect() }
        }.getOrDefault(false)
        val termux = state?.let { JSONObject(it.json()) } ?: JSONObject().put("installed", false).put("permitted", false).put("answered", false).put("agents", JSONArray()).put("steps", JSONArray(Termux.STEPS)).put("note", "Termux did not answer.")
        return JSONObject().put("termux", termux).put("ollama", JSONObject().put("base", base).put("answers", answers))
    }

    /** The editor's routes (Editor.kt), in the desktop's /api/edit shapes. */
    private fun edit(req: Request, m: String, parts: List<String>): Reply {
        val id = parts[1]
        val sub = parts.getOrNull(2)
        return when {
            id == "-" && sub == "status" -> json(200, JSONObject()
                .put("ffmpeg", JSONObject().put("found", true).put("path", "Android MediaCodec").put("version", "").put("subtitles", false))
                .put("tts", JSONObject.NULL))
            id == "-" && sub == "jobs" && parts.size == 4 -> editor.job(parts[3])?.let { json(200, it) } ?: error(404, "There is no such export.")
            m == "GET" && sub == null -> json(200, editor.info(id))
            m == "POST" && sub == "ops" -> json(200, editor.apply(id, body(req)))
            m == "POST" && sub == "revert" -> json(200, editor.revert(id, body(req).let { if (it.has("version")) it.getInt("version") else null }))
            m == "POST" && sub == "export" -> json(200, editor.export(id, body(req)))
            m == "POST" -> error(400, Editor.UNSUPPORTED)
            else -> error(404, "This is not on Android: FormREC's desktop app has it.")
        }
    }

    /** A camera take the window recorded with the effects (web/src/android.ts `recordInWindow`): a WebM track, saved as a recording. */
    private fun upload(req: Request): Reply {
        if (req.length <= 0 || req.length > STAGE_LIMIT) return error(413, "The take is empty or too large to save.")
        val title = (req.query["title"] ?: "Camera recording").trim().take(120).ifEmpty { "Camera recording" }
        val (id, dir) = library.reserve(title)
        val file = File(dir, "track-camera.webm")
        file.outputStream().use { out ->
            val buf = ByteArray(64 * 1024)
            var left = req.length
            while (left > 0) {
                val n = req.input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                if (n < 0) break
                out.write(buf, 0, n)
                left -= n
            }
        }
        val ms = req.query["durationMs"]?.toLongOrNull()?.coerceIn(0, 24L * 3600 * 1000) ?: 0
        return json(200, library.save(id, title, listOf(Library.Take(file, "camera", ms)), 0, 0, "Recorded on Android with the camera effects."))
    }

    /**
     * The player's effects on Android: the camera bubble's layout over a screen take (effects.json beside the recording,
     * the player's default bubble until one is saved) and the Noise filter's per-recording setting (noise-filter.json);
     * the filter itself runs in the window (RNNoise WebAssembly), as on the desktop.
     */
    private fun effects(req: Request, parts: List<String>): Reply {
        val dir = library.folder(parts[1])?.takeIf { it.isDirectory } ?: return error(404, "There is no recording ${parts[1]}.")
        if (parts.size == 3 && parts[2] == "noise-filter") {
            val file = File(dir, "noise-filter.json")
            val setting = runCatching { JSONObject(file.readText()).opt("enabled") as? Boolean }.getOrNull()
            if (req.method == "PUT") {
                val next = body(req).opt("enabled") as? Boolean
                if (next == null) file.delete() else Library.write(file, JSONObject().put("enabled", next).toString().toByteArray())
                return json(200, JSONObject().put("recordingId", parts[1]).put("enabled", next ?: false).put("setting", next ?: JSONObject.NULL).put("default", false))
            }
            return json(200, JSONObject().put("recordingId", parts[1]).put("enabled", setting ?: false).put("setting", setting ?: JSONObject.NULL).put("default", false))
        }
        if (parts.size != 2) return error(404, "This is not on Android: FormREC's desktop app has it.")
        val file = File(dir, "effects.json")
        val stored = runCatching { JSONObject(file.readText()) }.getOrNull()
        return when (req.method) {
            "GET" -> stored?.let { json(200, JSONObject().put("recordingId", parts[1]).put("stored", true).put("effects", it)) } ?: error(404, "No layout is stored for this recording.")
            "PUT" -> {
                val next = stored ?: JSONObject()
                    .put("bubble", JSONObject().put("shape", "circle").put("size", 3).put("position", JSONObject().put("corner", "bottom-right")).put("frame", JSONObject().put("style", "ring").put("color", "#ffffff")))
                    .put("spans", JSONArray())
                val patch = body(req)
                for (key in patch.keys()) next.put(key, patch.get(key))
                Library.write(file, next.toString().toByteArray())
                json(200, JSONObject().put("recordingId", parts[1]).put("stored", true).put("effects", next))
            }
            "DELETE" -> { file.delete(); json(200, JSONObject().put("ok", true)) }
            else -> error(405, "Not here.")
        }
    }

    /** A file the window made (a blob it would download) is kept in the app's cache for the save sheet, never downloaded. */
    private fun stage(req: Request): Reply {
        val name = (req.query["name"] ?: "FormREC export").replace(Regex("[^A-Za-z0-9 ._()-]"), "_").trim('.', ' ').take(120).ifEmpty { "FormREC export" }
        if (req.length <= 0 || req.length > STAGE_LIMIT) return error(413, "The file is empty or too large to save.")
        val dir = File(context.cacheDir, "exports/${random().take(12)}").apply { mkdirs() }
        val file = File(dir, name)
        file.outputStream().use { out ->
            val buf = ByteArray(64 * 1024)
            var left = req.length
            while (left > 0) {
                val n = req.input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                if (n < 0) break
                out.write(buf, 0, n)
                left -= n
            }
        }
        return json(200, JSONObject().put("path", file.path).put("name", name))
    }

    private fun write(out: OutputStream, req: Request, reply: Reply) {
        val head = StringBuilder()
        var status = reply.status
        var start = 0L
        var length: Long
        val stream: InputStream?
        when {
            reply.file != null -> {
                val total = reply.file.length()
                length = total
                val range = req.headers["range"]?.let { Regex("^bytes=(\\d*)-(\\d*)$").find(it) }
                if (range != null) {
                    val (a, b) = range.destructured
                    val from = a.toLongOrNull() ?: (total - (b.toLongOrNull() ?: 0)).coerceAtLeast(0)
                    val to = if (a.isEmpty()) total - 1 else (b.toLongOrNull() ?: (total - 1)).coerceAtMost(total - 1)
                    if (from > to || from >= total) {
                        out.write("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$total\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                        return
                    }
                    status = 206
                    start = from
                    length = to - from + 1
                    head.append("Content-Range: bytes $from-$to/$total\r\n")
                }
                head.append("Accept-Ranges: bytes\r\n")
                stream = reply.file.inputStream().also { it.skip(start) }
            }
            reply.asset != null -> {
                val bytes = context.assets.open(reply.asset).use { it.readBytes() }
                length = bytes.size.toLong()
                stream = bytes.inputStream()
            }
            else -> {
                length = reply.body.size.toLong()
                stream = null
            }
        }
        val reason = mapOf(200 to "OK", 206 to "Partial Content", 401 to "Unauthorized", 404 to "Not Found", 405 to "Method Not Allowed", 413 to "Payload Too Large", 421 to "Misdirected Request", 500 to "Internal Server Error")[status] ?: "Status"
        val text = StringBuilder("HTTP/1.1 $status $reason\r\nContent-Type: ${reply.type}\r\nContent-Length: $length\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n")
        for ((k, v) in reply.extra) text.append("$k: $v\r\n")
        text.append(head).append("\r\n")
        out.write(text.toString().toByteArray())
        if (req.method != "HEAD") {
            if (stream != null) stream.use { input ->
                val buf = ByteArray(64 * 1024)
                var left = length
                while (left > 0) {
                    val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                    if (n < 0) break
                    out.write(buf, 0, n)
                    left -= n
                }
            } else out.write(reply.body)
        }
        out.flush()
    }
}
