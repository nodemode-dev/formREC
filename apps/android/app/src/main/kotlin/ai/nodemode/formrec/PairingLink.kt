package ai.nodemode.formrec

import java.net.URI

/**
 * The link FormRec's QR code carries: https://192.168.1.20:8771/phone/#pair=123456 (apps/mobile-api.md, 1).
 * Scanned, pasted or typed, it gives the computer's address, its port and the one-time code.
 */
data class PairingLink(val host: String, val port: Int, val code: String) {
    companion object {
        /** FormRec's guest listener port when a typed address leaves it out. */
        const val DEFAULT_PORT = 8771

        /** Accepts the full link, or "host" or "host:port" with the code typed separately. Null when it is not enough. */
        fun parse(text: String, typedCode: String = ""): PairingLink? {
            val trimmed = text.trim()
            if (trimmed.isEmpty()) return null
            val uri = runCatching { URI(if ("://" in trimmed) trimmed else "https://$trimmed") }.getOrNull() ?: return null
            if (uri.scheme != "https") return null
            val host = uri.host?.takeIf { it.isNotEmpty() } ?: return null
            var code = typedCode.filter { it.isDigit() }
            uri.fragment?.split('&')?.forEach { pair ->
                val kv = pair.split('=', limit = 2)
                if (kv.size == 2 && kv[0] == "pair") code = kv[1].filter { it.isDigit() }
            }
            if (code.length != 6) return null
            return PairingLink(host, if (uri.port > 0) uri.port else DEFAULT_PORT, code)
        }
    }
}
