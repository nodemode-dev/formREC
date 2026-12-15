package ai.nodemode.formrec

import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class SecretsError(message: String) : Exception(message)

/**
 * The shared key store's Android branch (form_secrets.py, CONTRACTS.md C5 rules c to f) in the language of this
 * engine, which on Android is Kotlin: the same sealed file `<data>/secrets.sealed` (FSS1, a 12-byte nonce, AES-256-GCM
 * with the tag at the end, the additional data `form-secrets:<app id>`, a JSON map of name to value), sealed with the
 * data key FormSecretKey unwraps from the Android Keystore. No key file is ever written. A file that does not open is
 * reported, never treated as empty, and nothing is written over it. Values are never logged or returned in an error.
 */
class FormSecrets(appId: String, dataDir: File, androidKey: ByteArray) {
    companion object {
        private val MAGIC = "FSS1".toByteArray()
        private const val NONCE = 12
        private const val TAG_BITS = 128
        private const val KEY_BYTES = 32
        const val FILE_NAME = "secrets.sealed"

        private fun checkName(name: String): String {
            if (name.isEmpty() || name.startsWith(".") || name.any { it.code < 32 }) {
                throw SecretsError("a secret name must be a non-empty string without control characters, not starting with a dot")
            }
            return name
        }
    }

    val file = File(dataDir, FILE_NAME)
    private val aad: ByteArray
    private val key: ByteArray
    private val lock = Any()
    private val random = SecureRandom()

    init {
        if (appId.isEmpty() || appId.any { it == '/' || it == '\\' || it == ':' }) throw SecretsError("the app id must be a plain non-empty name")
        if (androidKey.size != KEY_BYTES) throw SecretsError("the Android data key must be 32 bytes")
        aad = "form-secrets:$appId".toByteArray(Charsets.UTF_8)
        key = androidKey.copyOf()
    }

    fun where(): JSONObject = JSONObject().put("store", "file").put("backend", "encrypted file, its key in the Android Keystore")

    private fun readMap(): MutableMap<String, String> {
        if (!file.exists()) return mutableMapOf()
        val blob = try { file.readBytes() } catch (e: Exception) {
            throw SecretsError("the sealed file $file cannot be read (${e.javaClass.simpleName})")
        }
        if (blob.size < MAGIC.size + NONCE + 16 || !blob.copyOfRange(0, MAGIC.size).contentEquals(MAGIC)) throw SecretsError("the sealed file $file is damaged")
        val plain = try {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, blob, MAGIC.size, NONCE))
                updateAAD(aad)
                doFinal(blob, MAGIC.size + NONCE, blob.size - MAGIC.size - NONCE)
            }
        } catch (e: Exception) {
            throw SecretsError("the sealed file $file does not open with its key; nothing was changed")
        }
        val found = try { JSONObject(String(plain, Charsets.UTF_8)) } catch (e: Exception) {
            throw SecretsError("the sealed file $file opened but holds no valid map")
        } finally {
            plain.fill(0)
        }
        val out = mutableMapOf<String, String>()
        for (name in found.keys()) {
            val value = found.get(name)
            if (value !is String) throw SecretsError("the sealed file $file opened but holds no valid map")
            out[name] = value
        }
        return out
    }

    private fun writeMap(values: Map<String, String>) {
        val nonce = ByteArray(NONCE).also { random.nextBytes(it) }
        val json = JSONObject(LinkedHashMap(values.toSortedMap())).toString().toByteArray(Charsets.UTF_8)
        val sealed = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, nonce))
            updateAAD(aad)
            doFinal(json)
        }
        json.fill(0)
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, ".${file.name}.${android.os.Process.myPid()}.${Thread.currentThread().id}.tmp")
        try {
            FileOutputStream(tmp).use { out ->
                out.write(MAGIC + nonce + sealed)
                out.flush()
                out.fd.sync()
            }
            tmp.setReadable(false, false)
            tmp.setWritable(false, false)
            tmp.setReadable(true, true)
            tmp.setWritable(true, true)
            if (!tmp.renameTo(file)) throw SecretsError("the sealed file $file could not be replaced; nothing was changed")
        } catch (e: Exception) {
            tmp.delete()
            if (e is SecretsError) throw e
            throw SecretsError("the sealed file $file could not be written (${e.javaClass.simpleName}); nothing was changed")
        }
    }

    private fun fileChange(name: String, value: String?) {
        val values = readMap()
        if (value == null) {
            if (name !in values) return
            values.remove(name)
        } else {
            values[name] = value
        }
        writeMap(values)
    }

    fun get(name: String): String? = synchronized(lock) { readMap()[checkName(name)] }

    fun set(name: String, value: String) = synchronized(lock) { fileChange(checkName(name), value) }

    fun delete(name: String) = synchronized(lock) { fileChange(checkName(name), null) }

    fun names(): List<String> = synchronized(lock) { readMap().keys.sorted() }

    /** Seals a legacy plain value; the caller removes its plain copy only after this returns without throwing. */
    fun migratePlain(name: String, value: String?): String? = synchronized(lock) {
        checkName(name)
        if (value.isNullOrEmpty()) return null
        get(name)?.let { return it }
        set(name, value)
        if (get(name) != value) throw SecretsError("'$name' could not be sealed; keep the plain copy")
        value
    }
}
