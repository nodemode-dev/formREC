package ai.nodemode.formrec

import android.content.Context
import org.json.JSONObject

/** The computer this phone is paired with. [fingerprint] pins its self-signed certificate (apps/mobile-api.md, 1). */
data class Pairing(
    val host: String,
    val port: Int,
    /** SHA-256 of the certificate's DER bytes, upper-case hex pairs joined by colons. */
    val fingerprint: String,
    /** The `name=value` pair from the pairing reply's Set-Cookie, sent back as the Cookie header. */
    val cookie: String,
    val deviceName: String,
)

/** How the last upload ended, for the screen. */
data class UploadResult(val title: String, val recordingId: String?, val error: String?, val at: Long)

/** App-private preferences (not backed up: allowBackup is false in the manifest). */
object Settings {
    private const val FILE = "formrec"

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun pairing(context: Context): Pairing? {
        val json = prefs(context).getString("pairing", null) ?: return null
        return runCatching {
            JSONObject(json).let {
                Pairing(it.getString("host"), it.getInt("port"), it.getString("fingerprint"), it.getString("cookie"), it.getString("deviceName"))
            }
        }.getOrNull()
    }

    fun savePairing(context: Context, pairing: Pairing?) {
        val editor = prefs(context).edit()
        if (pairing == null) {
            editor.remove("pairing")
        } else {
            val json = JSONObject()
                .put("host", pairing.host).put("port", pairing.port).put("fingerprint", pairing.fingerprint)
                .put("cookie", pairing.cookie).put("deviceName", pairing.deviceName)
            editor.putString("pairing", json.toString())
        }
        editor.apply()
    }

    fun lastResult(context: Context): UploadResult? {
        val json = prefs(context).getString("lastResult", null) ?: return null
        return runCatching {
            JSONObject(json).let {
                UploadResult(it.getString("title"), it.optString("recordingId").ifEmpty { null }, it.optString("error").ifEmpty { null }, it.getLong("at"))
            }
        }.getOrNull()
    }

    fun saveResult(context: Context, result: UploadResult) {
        val json = JSONObject().put("title", result.title).put("recordingId", result.recordingId ?: "").put("error", result.error ?: "").put("at", result.at)
        prefs(context).edit().putString("lastResult", json.toString()).apply()
    }
}
