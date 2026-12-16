package ai.nodemode.formrec

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class ProviderError(message: String, val status: Int = 502) : Exception(message)

/**
 * The language model providers on Android (CONTRACTS.md C2), the same as src/features/ai/providers.ts: the nine presets
 * and the person's own, stored as `providers` in <data>/ai/settings.json, keys in FormSecrets under `provider:<id>`.
 * OpenCode picks the wire per model (gpt- ids /responses, models its list marks Anthropic-compatible /messages, the
 * rest /chat/completions); Anthropic uses Messages; every other preset chat completions. On Android, Ollama and LM
 * Studio take any address (another computer on the network, or Termux on this device). A key goes only to its
 * provider's own address, and only over https or to this device.
 */
class Providers(private val dataDir: File, private val secrets: FormSecrets, private val library: Library) {
    data class Preset(val id: String, val name: String, val base: String, val local: Boolean)

    companion object {
        val PRESETS = listOf(
            Preset("opencode-zen", "OpenCode", "https://opencode.ai/inference/openai/v1", false),
            Preset("opencode-go", "OpenCode Go", "https://opencode.ai/zen/go/v1", false),
            Preset("anthropic", "Anthropic", "https://api.anthropic.com/v1", false),
            Preset("openai", "OpenAI", "https://api.openai.com/v1", false),
            Preset("xai", "xAI", "https://api.x.ai/v1", false),
            Preset("google", "Google", "https://generativelanguage.googleapis.com/v1beta/openai", false),
            Preset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", false),
            Preset("ollama", "Ollama", "http://127.0.0.1:11434/v1", true),
            Preset("lmstudio", "LM Studio", "http://127.0.0.1:1234/v1", true),
        )
        private const val OPENCODE_OPENAI = "https://opencode.ai/inference/openai/v1"
        private const val OPENCODE_OLD = "https://opencode.ai/zen/v1"
        private const val OPENCODE_MODELS = "https://opencode.ai/inference/v1/models"
        private const val OPENCODE_MESSAGES = "https://opencode.ai/inference/anthropic/v1/messages"
        private const val ANTHROPIC_VERSION = "2023-06-01"
        private val ID = Regex("^[a-z0-9][a-z0-9-]{0,40}$")
        private val MODEL = Regex("^[a-zA-Z0-9._:/@-]{0,160}$")
        fun keyRef(id: String) = "provider:$id"
    }

    private val file = File(dataDir, "ai/settings.json")
    private val lock = Any()
    private val listed = mutableMapOf<String, List<Pair<String, Boolean>>>()

    private fun stored(): JSONObject = runCatching { JSONObject(file.readText()) }.getOrDefault(JSONObject())

    private fun preset(id: String) = PRESETS.firstOrNull { it.id == id }

    private fun normalised(given: JSONObject?): JSONObject {
        val list = JSONArray()
        val kept = given?.optJSONArray("list") ?: JSONArray()
        val byId = (0 until kept.length()).mapNotNull { kept.optJSONObject(it) }.associateBy { it.optString("id") }
        for (p in PRESETS) {
            val old = byId[p.id]?.takeIf { it.optString("kind") == "preset" }
            val oldBase = old?.optString("base_url").orEmpty()
            val base = when {
                p.local && oldBase.matches(Regex("^https?://\\S+$")) -> oldBase
                p.id == "opencode-zen" && oldBase == OPENCODE_OLD -> oldBase
                else -> p.base
            }
            list.put(JSONObject().put("id", p.id).put("kind", "preset").put("name", p.name).put("base_url", base)
                .put("model", old?.optString("model").orEmpty()).put("key_ref", keyRef(p.id)))
        }
        for (own in byId.values) {
            val id = own.optString("id")
            if (own.optString("kind") != "custom" || preset(id) != null || !ID.matches(id)) continue
            val base = own.optString("base_url")
            if (!base.matches(Regex("^https?://\\S{1,300}$"))) continue
            list.put(JSONObject().put("id", id).put("kind", "custom").put("name", own.optString("name").take(80).ifBlank { id })
                .put("base_url", base).put("model", own.optString("model").takeIf { MODEL.matches(it) }.orEmpty()).put("key_ref", keyRef(id)))
        }
        val wanted = given?.optString("active").orEmpty()
        val ids = (0 until list.length()).map { list.getJSONObject(it).getString("id") }
        return JSONObject().put("active", if (wanted in ids) wanted else "anthropic").put("list", list)
    }

    private fun entries(p: JSONObject): List<JSONObject> = (0 until p.getJSONArray("list").length()).map { p.getJSONArray("list").getJSONObject(it) }

    private fun needsKey(entry: JSONObject) = !(preset(entry.optString("id"))?.local ?: false)

    fun settings(): JSONObject = synchronized(lock) {
        val s = stored()
        val providers = normalised(s.optJSONObject("providers"))
        val keys = JSONObject()
        for (e in entries(providers)) keys.put(e.getString("id"), secrets.get(keyRef(e.getString("id"))) != null)
        val active = entries(providers).first { it.getString("id") == providers.getString("active") }
        JSONObject()
            .put("provider", "anthropic").put("model", active.optString("model")).put("auto", JSONArray())
            .put("embeddings", JSONObject().put("provider", "builtin"))
            .put("providers", providers)
            .put("assistant", JSONObject().put("enabled", s.optJSONObject("assistant")?.optBoolean("enabled") ?: false))
            .put("keys", keys).put("keyStore", secrets.where().getString("backend"))
            .put("hasKey", keys.optBoolean(active.getString("id")) || !needsKey(active)).put("hasTtsKey", false)
            .put("android", true)
    }

    fun put(patch: JSONObject): JSONObject = synchronized(lock) {
        val s = stored()
        val before = normalised(s.optJSONObject("providers"))
        var providers = if (patch.has("providers")) normalised(patch.getJSONObject("providers")) else before
        if (patch.has("model") && !patch.has("providers")) {
            val model = patch.optString("model")
            if (!MODEL.matches(model)) throw ProviderError("That model name has characters FormREC does not take.", 400)
            for (e in entries(providers)) if (e.getString("id") == providers.getString("active")) e.put("model", model)
        }
        for (e in entries(providers)) {
            val p = preset(e.getString("id")) ?: continue
            if (!p.local && e.getString("base_url") != p.base && !(p.id == "opencode-zen" && e.getString("base_url") == OPENCODE_OLD)) {
                throw ProviderError("A preset keeps its own address; only Ollama, LM Studio and your own providers take another.", 400)
            }
        }
        s.put("providers", providers)
        patch.optJSONObject("assistant")?.let { s.put("assistant", JSONObject().put("enabled", it.optBoolean("enabled"))) }
        Library.write(file, (s.toString(2) + "\n").toByteArray())
        if (patch.has("key")) store(providers.getString("active"), patch.opt("key"))
        patch.optJSONObject("providerKey")?.let { pk ->
            val id = pk.optString("id")
            if (entries(providers).any { it.getString("id") == id }) store(id, pk.opt("key"))
        }
        val kept = entries(providers).map { it.getString("id") }.toSet()
        for (gone in entries(before)) if (gone.getString("id") !in kept) secrets.delete(keyRef(gone.getString("id")))
        settings()
    }

    private fun store(id: String, value: Any?) {
        if (value == null || value == JSONObject.NULL) secrets.delete(keyRef(id))
        else if (value is String && value.isNotBlank()) secrets.set(keyRef(id), value.trim())
    }

    private fun entry(id: String?): JSONObject {
        val p = normalised(stored().optJSONObject("providers"))
        val want = id ?: p.getString("active")
        return entries(p).firstOrNull { it.getString("id") == want } ?: throw ProviderError("There is no provider $want.", 404)
    }

    private fun address(e: JSONObject, route: String): String {
        val base = e.getString("base_url").trimEnd('/')
        if (e.getString("id") == "opencode-zen" && base == OPENCODE_OPENAI) {
            if (route == "/models") return OPENCODE_MODELS
            if (route == "/messages") return OPENCODE_MESSAGES
        }
        return base + route
    }

    private fun send(e: JSONObject, url: String, key: String?, messages: Boolean, body: JSONObject?): JSONObject {
        val base = e.getString("base_url")
        val loop = runCatching { URL(base).host in setOf("127.0.0.1", "localhost", "[::1]", "::1") }.getOrDefault(false)
        if (key != null && !base.startsWith("https://") && !loop) throw ProviderError("FormREC sends ${e.getString("name")}'s key only over https or to this device; change the address to https://", 400)
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15_000
            readTimeout = 120_000
            requestMethod = if (body == null) "GET" else "POST"
            setRequestProperty("content-type", "application/json")
            if (messages) setRequestProperty("anthropic-version", ANTHROPIC_VERSION)
            if (key != null && e.getString("id") == "anthropic") setRequestProperty("x-api-key", key)
            else if (key != null) setRequestProperty("authorization", "Bearer $key")
        }
        try {
            if (body != null) {
                conn.doOutput = true
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val status = conn.responseCode
            val text = (if (status in 200..299) conn.inputStream else conn.errorStream)?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
            val json = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
            if (status !in 200..299) {
                val err = json.opt("error")
                val said = (err as? String) ?: (err as? JSONObject)?.optString("message").orEmpty()
                throw ProviderError("${e.getString("name")} answered $status${if (said.isNotEmpty()) ": $said" else ""}", if (status == 401) 401 else 502)
            }
            return json
        } catch (x: ProviderError) {
            throw x
        } catch (x: Exception) {
            throw ProviderError("${e.getString("name")} could not be reached: ${x.message ?: x.javaClass.simpleName}")
        } finally {
            conn.disconnect()
        }
    }

    private fun saysAnthropic(m: JSONObject): Boolean {
        if (m.optString("recommended_api") == "messages" || m.optJSONObject("api")?.has("messages") == true) return true
        return listOf("owned_by", "provider", "type", "format").any { m.optString(it).lowercase().contains("anthropic") }
    }

    fun models(id: String?): JSONObject {
        val e = entry(id)
        val key = secrets.get(keyRef(e.getString("id")))
        val body = send(e, address(e, "/models"), key, e.getString("id") == "anthropic", null)
        val rows = body.optJSONArray("data") ?: body.optJSONArray("models") ?: JSONArray()
        val out = sortedMapOf<String, Boolean>()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val name = row.optString("id").ifEmpty { row.optString("name") }.removePrefix("models/")
            if (name.isNotEmpty()) out[name] = e.getString("id") == "anthropic" || saysAnthropic(row)
        }
        listed[e.getString("base_url")] = out.map { it.key to it.value }
        return JSONObject().put("models", JSONArray(out.map { JSONObject().put("id", it.key).put("messages", it.value) }))
    }

    private fun wire(e: JSONObject, model: String): String {
        if (e.getString("id") == "anthropic") return "messages"
        if (e.getString("id") != "opencode-zen") return "chat-completions"
        if (model.startsWith("gpt-")) return "responses"
        val known = listed[e.getString("base_url")] ?: runCatching { models(e.getString("id")); listed[e.getString("base_url")] }.getOrNull() ?: emptyList()
        return if (known.any { it.first == model && it.second }) "messages" else "chat-completions"
    }

    fun complete(system: String, user: String): Pair<String, String> {
        val e = entry(null)
        val model = e.optString("model")
        val key = secrets.get(keyRef(e.getString("id")))
        if (model.isEmpty()) throw ProviderError("Choose a model for ${e.getString("name")} in Settings, AI.", 400)
        if (needsKey(e) && key == null) throw ProviderError("${e.getString("name")} needs a key: add one in Settings, AI.", 400)
        val w = wire(e, model)
        val messages = JSONArray().put(JSONObject().put("role", "user").put("content", user))
        val body = when (w) {
            "messages" -> JSONObject().put("model", model).put("max_tokens", 2048).put("system", system).put("messages", messages)
            "responses" -> JSONObject().put("model", model).put("max_output_tokens", 2048).put("instructions", system).put("input", messages)
            else -> JSONObject().put("model", model).put("max_tokens", 2048)
                .put("messages", JSONArray().put(JSONObject().put("role", "system").put("content", system)).put(messages.getJSONObject(0)))
        }
        val route = when (w) { "messages" -> "/messages"; "responses" -> "/responses"; else -> "/chat/completions" }
        val reply = send(e, address(e, route), key, w == "messages", body)
        val text = when (w) {
            "messages" -> reply.optJSONArray("content")?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) }.filter { it.optString("type") == "text" }.joinToString("") { it.optString("text") } }
            "responses" -> reply.optString("output_text").ifEmpty {
                reply.optJSONArray("output")?.let { o -> (0 until o.length()).flatMap { i -> o.optJSONObject(i)?.optJSONArray("content")?.let { c -> (0 until c.length()).mapNotNull { c.optJSONObject(it) } } ?: emptyList() }.filter { it.optString("type") == "output_text" }.joinToString("") { it.optString("text") } }
            }
            else -> reply.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content")
        }?.trim().orEmpty()
        if (text.isEmpty()) throw ProviderError("${e.getString("name")} answered in a shape FormREC does not know.")
        return text to model
    }

    /** Ask your recordings, on Android: the answer rests on each recording's title, summary, date, length and transcript. */
    fun ask(question: String): JSONObject {
        val all = library.list()
        var budget = 60_000
        val lines = (0 until minOf(all.length(), 200)).mapNotNull { all.optJSONObject(it) }.joinToString("\n") { r ->
            val said = library.transcriptText(r.optString("id"), minOf(4_000, maxOf(0, budget))).also { budget -= it.length }
            "- ${r.optString("title")} (${r.optString("createdAt").take(10)}, ${r.optLong("durationMs") / 1000} s, id ${r.optString("id")}): ${r.optString("summary")}" +
                if (said.isNotEmpty()) "\n  Transcript: $said" else ""
        }
        val system = "You answer questions about the person's FormREC recordings. Use only the list below; say so when it does not hold the answer.\n\nRecordings:\n${lines.ifEmpty { "(none yet)" }}"
        val (answer, model) = complete(system, question.take(4000))
        return JSONObject().put("answer", answer).put("markdown", answer).put("citations", JSONArray())
            .put("provider", "anthropic").put("model", model).put("mode", "keyword")
            .put("warning", "On Android, Ask answers from your recordings' titles, summaries, dates and transcripts (Transcribe in a recording's Transcript panel makes one on this device), without citing moments.")
    }
}
