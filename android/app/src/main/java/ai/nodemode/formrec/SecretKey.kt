package ai.nodemode.formrec

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Shared data key for form_secrets.py (CONTRACTS.md C5 c). Copy unchanged except the package line.
 *
 * A 32-byte AES-256 data key is wrapped by an Android Keystore key (AES-GCM) and kept in
 * noBackupFilesDir. FormSecretKey.load returns the unwrapped bytes for Python, in-process only.
 * It creates the Keystore key and the wrapped blob only when neither exists. Any other state
 * (one missing, unwrap failure, malformed blob) throws SecretKeyError with a plain message, so
 * the engine start fails and nothing is ever silently replaced.
 */
class SecretKeyError(message: String) : Exception(message)

object FormSecretKey {
    private const val STORE = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val VERSION: Byte = 1
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val KEY_BYTES = 32
    private const val BLOB_BYTES = 1 + IV_BYTES + KEY_BYTES + TAG_BITS / 8

    private val lock = Any()

    fun load(context: Context, alias: String): ByteArray = synchronized(lock) {
        require(alias.matches(Regex("[A-Za-z0-9._-]{1,64}"))) { "the key alias must be a plain name" }
        val store = try {
            KeyStore.getInstance(STORE).apply { load(null) }
        } catch (e: Exception) {
            throw SecretKeyError("The Android Keystore cannot be opened, so saved keys cannot be read. The engine was not started.")
        }
        val file = File(context.noBackupFilesDir, "$alias.wrapped")
        val hasKey = try { store.containsAlias(alias) } catch (e: Exception) { false }
        val hasBlob = file.exists()
        return when {
            hasKey && hasBlob -> unwrap(store, alias, file)
            !hasKey && !hasBlob -> create(store, alias, file)
            hasKey -> throw SecretKeyError("The saved data key is missing while its Keystore key exists. Saved keys cannot be opened and nothing was replaced. Clear the app's storage to start over.")
            else -> throw SecretKeyError("The Keystore key that protects saved keys is gone. Saved keys cannot be opened and nothing was replaced. Clear the app's storage to start over.")
        }
    }

    private fun unwrap(store: KeyStore, alias: String, file: File): ByteArray {
        val blob = try { AtomicFile(file).readFully() } catch (e: Exception) {
            throw SecretKeyError("The saved data key cannot be read. The engine was not started.")
        }
        if (blob.size != BLOB_BYTES || blob[0] != VERSION) {
            throw SecretKeyError("The saved data key is damaged. Saved keys cannot be opened and nothing was replaced.")
        }
        val wrapping = try { store.getKey(alias, null) as? SecretKey } catch (e: Exception) { null }
            ?: throw SecretKeyError("The Keystore key that protects saved keys cannot be used. The engine was not started.")
        val raw = try {
            Cipher.getInstance(TRANSFORM).run {
                init(Cipher.DECRYPT_MODE, wrapping, GCMParameterSpec(TAG_BITS, blob, 1, IV_BYTES))
                doFinal(blob, 1 + IV_BYTES, blob.size - 1 - IV_BYTES)
            }
        } catch (e: Exception) {
            throw SecretKeyError("The saved data key does not open with its Keystore key. Saved keys cannot be opened and nothing was replaced.")
        }
        if (raw.size != KEY_BYTES) {
            raw.fill(0)
            throw SecretKeyError("The saved data key has the wrong size. Saved keys cannot be opened and nothing was replaced.")
        }
        return raw
    }

    private fun create(store: KeyStore, alias: String, file: File): ByteArray {
        val wrapping = try {
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
                init(
                    KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .build()
                )
                generateKey()
            }
        } catch (e: Exception) {
            throw SecretKeyError("A Keystore key could not be made, so keys cannot be saved. The engine was not started.")
        }
        val fresh = ByteArray(KEY_BYTES).also { SecureRandom().nextBytes(it) }
        val atomic = AtomicFile(file)
        try {
            val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.ENCRYPT_MODE, wrapping) }
            val iv = cipher.iv
            check(iv.size == IV_BYTES)
            val sealed = cipher.doFinal(fresh)
            val blob = byteArrayOf(VERSION) + iv + sealed
            check(blob.size == BLOB_BYTES)
            file.parentFile?.mkdirs()
            val out = atomic.startWrite()
            try {
                out.write(blob)
                atomic.finishWrite(out)
            } catch (e: Exception) {
                atomic.failWrite(out)
                throw e
            }
        } catch (e: Exception) {
            fresh.fill(0)
            runCatching { file.delete() }
            runCatching { store.deleteEntry(alias) }
            throw SecretKeyError("The data key could not be saved. Nothing was kept; the engine was not started.")
        }
        return fresh
    }
}
