package ai.nodemode.formrec

import android.annotation.SuppressLint
import java.io.IOException
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import org.json.JSONObject

/** What the computer said about one chunk (apps/mobile-api.md, 3). */
sealed interface ChunkReply {
    /** Stored; the computer now holds [next] chunks. */
    data class Accepted(val next: Int) : ChunkReply
    /** Already held (a reply was lost); the computer holds [next]. */
    data class Behind(val next: Int) : ChunkReply
    /** Sent ahead of what the computer holds; resume from [next]. */
    data class Ahead(val next: Int) : ChunkReply
    /** Try again after a wait (5xx, 429). */
    data class Retry(val message: String) : ChunkReply
    /** Never retry (not an MP4, too large, complete or gone). */
    data class Fatal(val message: String) : ChunkReply
}

/** A reply that is not a success; [final] means retrying cannot help. */
class FormRecException(val status: Int, message: String, val final: Boolean) : IOException(message)

/** "AA:BB:..." of the SHA-256 of a certificate's DER bytes: how FormRec prints its fingerprint. */
fun fingerprintOf(certificate: X509Certificate): String =
    MessageDigest.getInstance("SHA-256").digest(certificate.encoded).joinToString(":") { "%02X".format(it) }

/**
 * FormRec's phone API over HTTPS (apps/mobile-api.md). The computer's certificate is self-signed, so the client trusts
 * exactly the certificate whose fingerprint the person confirmed at pairing: [pinned] is that fingerprint, or null for
 * the one request that only observes it. Plain [HttpsURLConnection]; no cookie jar (the cookie is sent by hand).
 */
class FormRecClient(private val host: String, private val port: Int, private val pinned: String?, private val cookie: String? = null) {
    /** The fingerprint the server presented on the last connection. */
    @Volatile var observed: String? = null
        private set

    constructor(pairing: Pairing) : this(pairing.host, pairing.port, pairing.fingerprint, pairing.cookie)

    // Pinning on purpose: the computer's certificate is self-signed, so the only trust is the fingerprint the person
    // confirmed at pairing (apps/mobile-api.md, 1). Every other certificate is refused, and so is a changed one.
    @SuppressLint("CustomX509TrustManager")
    private val trust = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
            throw CertificateException("no client certificates")
        }

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            val seen = fingerprintOf(chain[0])
            observed = seen
            if (pinned != null && !seen.equals(pinned, ignoreCase = true)) throw CertificateException("This is not the computer FormRec was paired with: its certificate changed.")
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private val sslFactory = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
    private val origin = "https://$host:$port"

    private fun open(path: String, method: String, query: String = ""): HttpsURLConnection {
        val connection = URL("$origin$path$query").openConnection() as HttpsURLConnection
        connection.sslSocketFactory = sslFactory
        // The pinned certificate is the identity; the name in it is the computer's address, not something to match.
        connection.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true }
        connection.requestMethod = method
        connection.connectTimeout = 10_000
        connection.readTimeout = 30_000
        // The listener refuses a POST whose Origin is not its own (apps/mobile-api.md, 2).
        if (method != "GET") connection.setRequestProperty("Origin", origin)
        if (cookie != null) connection.setRequestProperty("Cookie", cookie)
        return connection
    }

    private class Reply(val status: Int, val body: String, val setCookie: String?)

    private fun call(path: String, method: String = "GET", json: JSONObject? = null, bytes: ByteArray? = null, query: String = ""): Reply {
        val connection = open(path, method, query)
        try {
            val payload = json?.toString()?.toByteArray() ?: bytes
            if (payload != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", if (json != null) "application/json" else "application/octet-stream")
                connection.setFixedLengthStreamingMode(payload.size)
                connection.outputStream.use { it.write(payload) }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
            return Reply(status, body, connection.headerFields["Set-Cookie"]?.firstOrNull())
        } finally {
            connection.disconnect()
        }
    }

    private fun errorOf(reply: Reply): JSONObject = runCatching { JSONObject(reply.body) }.getOrDefault(JSONObject())

    // Pairing

    /** Connect once and read the certificate's fingerprint, to show the person before they trust it. */
    fun observeFingerprint(): String {
        runCatching { call("/phone/api/me") }
        return observed ?: throw IOException("Could not reach the computer at $host. Is FormRec's phone switch on, on the same network?")
    }

    /** Exchange the six-digit code for the device's cookie: the `name=value` pair. */
    fun pair(code: String, name: String): String {
        val reply = call("/api/pair", "POST", JSONObject().put("code", code).put("name", name))
        if (reply.status != 201) throw FormRecException(reply.status, errorOf(reply).optString("error", "The computer did not accept that code."), true)
        return reply.setCookie?.substringBefore(';')?.takeIf { '=' in it } ?: throw FormRecException(201, "The computer paired but sent no cookie.", true)
    }

    // Upload

    fun createUpload(mode: String, title: String): String {
        val reply = call("/phone/api/native/uploads", "POST", JSONObject().put("mode", mode).put("title", title).put("source", "android-projection"))
        if (reply.status != 201) throw FormRecException(reply.status, errorOf(reply).optString("error", "The computer did not start the upload."), reply.status == 401 || reply.status == 403)
        return JSONObject(reply.body).getString("id")
    }

    /** How many chunks the computer holds. */
    fun nextChunk(id: String): Int {
        val reply = call("/phone/api/native/uploads/$id")
        if (reply.status != 200) throw FormRecException(reply.status, errorOf(reply).optString("error", "The upload is gone."), reply.status == 404)
        return JSONObject(reply.body).getInt("next")
    }

    /** Send chunk [seq]. Network failures throw; the computer's answers are values. */
    fun sendChunk(id: String, seq: Int, bytes: ByteArray): ChunkReply {
        val reply = call("/phone/api/native/uploads/$id/chunks", "POST", bytes = bytes, query = "?seq=$seq")
        val answer = errorOf(reply)
        return when {
            reply.status == 200 -> {
                val next = answer.optInt("next", seq + 1)
                if (answer.optBoolean("accepted", true)) ChunkReply.Accepted(next) else ChunkReply.Behind(next)
            }
            reply.status == 409 && answer.has("next") && !answer.optBoolean("final") -> ChunkReply.Ahead(answer.getInt("next"))
            reply.status == 429 || reply.status in 500..599 -> ChunkReply.Retry(answer.optString("error", "busy"))
            else -> ChunkReply.Fatal(answer.optString("error", "The computer did not accept that."))
        }
    }

    /** Make the recording. Returns its id and title. */
    fun complete(id: String, title: String): Pair<String, String> {
        val reply = call("/phone/api/native/uploads/$id/complete", "POST", JSONObject().put("title", title))
        if (reply.status != 200) throw FormRecException(reply.status, errorOf(reply).optString("error", "The computer could not make the recording."), reply.status < 500 && reply.status != 429)
        val body = JSONObject(reply.body)
        return body.getString("id") to body.getString("title")
    }
}
