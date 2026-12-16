package ai.nodemode.formrec

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

/**
 * Files in and out of the app. Another app's video comes in only as a content: URI (never file:), copied with a size
 * cap into the app's own folder; a save goes out only through the system's save sheet (ACTION_CREATE_DOCUMENT), from
 * the library or the window's staged exports and nowhere else.
 */
object Files {
    private const val NAME_MAX = 120
    private const val IN_LIMIT = 8L * 1024 * 1024 * 1024
    private val unsafe = Regex("[^A-Za-z0-9 ._()-]")

    fun roots(context: Context): List<File> = listOf(
        File(context.filesDir, "formrec/recordings").canonicalFile,
        File(context.cacheDir, "exports").canonicalFile,
    )

    fun inside(context: Context, path: String): File? {
        val file = runCatching { File(path).canonicalFile }.getOrNull() ?: return null
        return file.takeIf { f -> f.isFile && roots(context).any { f.path.startsWith(it.path + File.separator) } }
    }

    fun displayName(context: Context, uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull() ?: uri.lastPathSegment?.substringAfterLast('/')

    /** A content: video, copied in; null for any other scheme, a type that is not a video FormREC opens, or one too large. */
    fun bringIn(context: Context, uri: Uri): Pair<File, String>? = runCatching {
        if (uri.scheme != "content") return null
        val mime = context.contentResolver.getType(uri).orEmpty()
        if (mime != "video/mp4" && mime != "video/webm") return null
        val given = displayName(context, uri)?.let { unsafe.replace(it, "_").trim('.', ' ') }.orEmpty()
        val name = given.ifEmpty { "Video" }.take(NAME_MAX)
        val inbox = File(context.cacheDir, "inbox").apply { mkdirs() }
        val target = File(inbox, "${System.nanoTime()}-$name")
        val copied = context.contentResolver.openInputStream(uri)?.use { input ->
            FileOutputStream(target).use { out ->
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > IN_LIMIT) return@use false
                    out.write(buf, 0, n)
                }
                true
            }
        } ?: false
        if (!copied) { target.delete(); return null }
        target to mime
    }.getOrNull()

    fun copyOut(context: Context, file: File, uri: Uri): Boolean = runCatching {
        context.contentResolver.openOutputStream(uri, "wt")?.use { out -> FileInputStream(file).use { it.copyTo(out) } } != null
    }.getOrDefault(false)
}
