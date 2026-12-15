package ai.nodemode.formrec

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Binder
import android.os.Process

class EngineProvider : ContentProvider() {
    data class Engine(val pkg: String, val address: String, val key: String, val mcp: String)

    companion object {
        const val PATH = "engine"
        private val COLUMNS = arrayOf("address", "key", "mcp")
        private val lock = Any()
        private var current: List<String>? = null

        fun publish(address: String, key: String, mcp: String = "") {
            synchronized(lock) { current = listOf(address, key, mcp) }
        }

        fun clear() {
            synchronized(lock) { current = null }
        }

        private fun snapshot(): List<String>? = synchronized(lock) { current }

        fun authority(pkg: String): String = "$pkg.engine"

        fun query(context: Context, pkg: String): Engine? = runCatching {
            context.contentResolver.query(Uri.parse("content://${authority(pkg)}/$PATH"), COLUMNS, null, null, null)?.use { rows ->
                if (!rows.moveToFirst()) return@use null
                Engine(pkg, rows.getString(0).orEmpty(), rows.getString(1).orEmpty(), rows.getString(2).orEmpty())
            }
        }.getOrNull()

        fun installed(context: Context, pkg: String): Boolean = runCatching { context.packageManager.getPackageInfo(pkg, 0) }.isSuccess

        fun sameSigner(context: Context, pkg: String): Boolean =
            context.packageManager.checkSignatures(context.packageName, pkg) == PackageManager.SIGNATURE_MATCH
    }

    override fun onCreate(): Boolean = true

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val rows = MatrixCursor(COLUMNS)
        val pm = context?.packageManager ?: return rows
        if (pm.checkSignatures(Binder.getCallingUid(), Process.myUid()) != PackageManager.SIGNATURE_MATCH) return rows
        val row = snapshot()
        if (uri.pathSegments == listOf(PATH) && row != null) rows.addRow(row.toTypedArray())
        return rows
    }

    override fun getType(uri: Uri): String? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
