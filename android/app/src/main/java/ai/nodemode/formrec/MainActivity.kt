package ai.nodemode.formrec

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.hardware.input.InputManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.InputDevice
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private var origin: String? = null
    private var shown = false
    private var loaded = false
    private val io = Executors.newSingleThreadExecutor()
    private var choosing: ValueCallback<Array<Uri>>? = null
    private var saving: Pair<String, File>? = null
    private data class Ask(val mic: Boolean, val title: String, val screen: Boolean, val camera: String)
    private var asking: Ask? = null
    private val app get() = application as FormrecApp
    private val onRecord: (JSONObject) -> Unit = { state -> web?.evaluateJavascript("window.__formrecRecord && window.__formrecRecord(${JSONObject.quote(state.toString())})", null) }

    private val chooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = choosing ?: return@registerForActivityResult
        choosing = null
        val data = result.data
        val clips = data?.clipData
        val picked = when {
            result.resultCode != RESULT_OK -> null
            clips != null -> Array(clips.itemCount) { clips.getItemAt(it).uri }
            data?.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(picked)
    }

    private val saver = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val (token, file) = saving ?: return@registerForActivityResult
        saving = null
        val uri = result.data?.data
        if (result.resultCode != RESULT_OK || uri == null) {
            done(token, "")
            return@registerForActivityResult
        }
        io.execute {
            val ok = Files.copyOut(this, file, uri)
            if (ok && file.path.startsWith(cacheDir.path)) file.delete()
            val label = if (ok) Files.displayName(this, uri) ?: file.name else ""
            runOnUiThread { done(token, label) }
        }
    }

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val ask = asking ?: return@registerForActivityResult
        asking = null
        val mic = ask.mic && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val cameraOk = ask.camera.isEmpty() || checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (!cameraOk) {
            RecordService.set(JSONObject().put("state", "idle").put("note", "FormREC may not use the camera, so the take did not start. Android settings, Apps, FormREC, Permissions can allow it."))
            return@registerForActivityResult
        }
        if (ask.mic && !mic) RecordService.set(JSONObject().put("state", "idle").put("note", "FormREC may not use the microphone, so the take records without sound. Android settings, Apps, FormREC, Permissions can allow it."))
        go(ask.copy(mic = mic))
    }

    private var media: PermissionRequest? = null

    private val mediaPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val request = media ?: return@registerForActivityResult
        media = null
        val allowed = request.resources.filter {
            (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) ||
                (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
        }
        if (allowed.isEmpty()) request.deny() else request.grant(allowed.toTypedArray())
    }

    private val projection = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val ask = asking ?: return@registerForActivityResult
        asking = null
        val data = result.data
        if (result.resultCode != RESULT_OK || data == null) {
            RecordService.set(JSONObject().put("state", "idle").put("note", "The screen recording was not started: Android asks each time, and it was not allowed."))
            return@registerForActivityResult
        }
        startTake(ask, result.resultCode, data)
    }

    private fun startTake(ask: Ask, code: Int, data: Intent?) {
        val start = Intent(this, RecordService::class.java).setAction(RecordService.START)
            .putExtra(RecordService.EXTRA_CODE, code)
            .putExtra(RecordService.EXTRA_MIC, ask.mic)
            .putExtra(RecordService.EXTRA_TITLE, ask.title)
            .putExtra(RecordService.EXTRA_SCREEN, ask.screen)
            .putExtra(RecordService.EXTRA_CAMERA, ask.camera)
        if (data != null) start.putExtra(RecordService.EXTRA_DATA, data)
        startForegroundService(start)
    }

    /** After the permissions: the screen needs Android's consent for this take; a camera-only take starts at once. */
    private fun go(ask: Ask) {
        if (ask.screen) consent(ask) else startTake(ask, 0, null)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = web
                if (view != null && view.canGoBack()) view.goBack() else moveTaskToBack(true)
            }
        })
        RecordService.listen(onRecord)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            say(getString(R.string.webview_old))
            return
        }
        app.engine.whenReady { result ->
            result.onSuccess { open(it); take(intent) }.onFailure { say(if (it is SecretKeyError) it.message.orEmpty() else getString(R.string.engine_failed, it.message ?: it.javaClass.simpleName)) }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (loaded) take(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        web?.evaluateJavascript("document.documentElement.setAttribute('data-form', ${JSONObject.quote(form())})", null)
    }

    override fun onDestroy() {
        RecordService.unlisten(onRecord)
        web?.let {
            root.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    private fun say(text: String) {
        root.removeAllViews()
        root.addView(TextView(this).apply {
            setTextColor(Color.rgb(237, 237, 237))
            textSize = 16f
            setPadding(48, 48, 48, 48)
            this.text = text
        })
    }

    private fun pointer(): Boolean {
        val input = getSystemService(InputManager::class.java)
        return input.inputDeviceIds.any { id -> input.getInputDevice(id)?.let { !it.isVirtual && it.supportsSource(InputDevice.SOURCE_MOUSE) } == true }
    }

    /** CONTRACTS.md C5: desktop at 1024dp or wider with a pointer, tablet at 600dp or wider, phone otherwise. */
    private fun form(): String {
        val dp = resources.configuration.screenWidthDp
        return when {
            dp >= 1024 && pointer() -> "desktop"
            dp >= 600 -> "tablet"
            else -> "phone"
        }
    }

    private fun take(intent: Intent?) {
        if (intent == null) return
        val uri: Uri = when (intent.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND -> if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            else -> null
        } ?: return
        intent.action = Intent.ACTION_MAIN
        io.execute {
            val got = Files.bringIn(this, uri)
            val rec = got?.let { (file, mime) -> runCatching { app.library.adopt(Files.displayName(this, uri)?.substringBeforeLast('.') ?: "Video", file, mime) }.getOrNull() }
            runOnUiThread {
                if (rec == null) Toast.makeText(this, R.string.open_failed, Toast.LENGTH_LONG).show()
                else web?.evaluateJavascript("location.hash = ${JSONObject.quote("#/f/" + rec.getString("id"))}", null)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun open(address: Engine.Address) {
        origin = address.origin
        val view = WebView(this)
        web = view
        view.setBackgroundColor(Color.BLACK)
        view.visibility = View.INVISIBLE
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            mediaPlaybackRequiresUserGesture = true
            userAgentString = "$userAgentString FormREC-Android/${BuildConfig.VERSION_NAME}"
        }
        val platform = JSONObject().put("os", "android").put("form", form()).toString()
        WebViewCompat.addDocumentStartJavaScript(view, "window.__FORM_PLATFORM__ = $platform;", setOf(address.origin))
        view.addJavascriptInterface(Bridge(), "FormrecAndroid")
        view.setDownloadListener { url, _, _, mime, _ ->
            val u = Uri.parse(url)
            val seg = u.pathSegments
            val file = if (ours(u) && seg.size == 4 && seg[0] == "api" && seg[1] == "recordings") app.library.media(seg[2], seg[3]) else null
            if (file != null) ask(file, file.name, mime.orEmpty().ifBlank { Engine.type(file.name) }, "")
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (ours(request.url)) return false
                if (request.url.scheme == "https" || request.url.scheme == "http") runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE)) }
                return true
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!ours(Uri.parse(url ?: ""))) return
                loaded = true
                if (!shown) {
                    shown = true
                    view.visibility = View.VISIBLE
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                root.removeView(view)
                view.destroy()
                web = null
                loaded = false
                shown = false
                recreate()
                return true
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            /** The window's own camera and microphone (the effects check and a camera take with effects): Android's runtime permissions first. */
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!ours(request.origin)) { request.deny(); return }
                val wanted = request.resources.filter { it == PermissionRequest.RESOURCE_VIDEO_CAPTURE || it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }
                if (wanted.isEmpty()) { request.deny(); return }
                val needs = wanted.map { if (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE) Manifest.permission.CAMERA else Manifest.permission.RECORD_AUDIO }
                    .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
                if (needs.isEmpty()) { request.grant(wanted.toTypedArray()); return }
                media?.deny()
                media = request
                mediaPermissions.launch(needs.toTypedArray())
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                choosing?.onReceiveValue(null)
                choosing = callback
                val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.contains('/') }
                val pick = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).apply {
                    type = types.singleOrNull() ?: "*/*"
                    if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                }
                return try {
                    chooser.launch(pick)
                    true
                } catch (_: ActivityNotFoundException) {
                    choosing = null
                    false
                }
            }
        }
        root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        view.loadUrl(Uri.parse(address.origin).buildUpon().path("/").appendQueryParameter("token", address.token).build().toString())
    }

    private fun ours(uri: Uri): Boolean {
        val here = origin?.let { Uri.parse(it) } ?: return false
        return uri.scheme == "http" && uri.host == here.host && uri.port == here.port
    }

    private fun done(token: String, label: String) {
        if (token.isEmpty()) {
            if (label.isNotEmpty()) Toast.makeText(this, label, Toast.LENGTH_SHORT).show()
            return
        }
        web?.evaluateJavascript("window.__formrecAndroidDone && window.__formrecAndroidDone(${JSONObject.quote(token)}, ${JSONObject.quote(label)})", null)
    }

    private fun ask(file: File, name: String, mime: String, token: String) {
        saving?.let { done(it.first, "") }
        saving = token to file
        val sheet = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime.ifBlank { "application/octet-stream" })
            .putExtra(Intent.EXTRA_TITLE, name)
        try {
            saver.launch(sheet)
        } catch (_: ActivityNotFoundException) {
            saving = null
            done(token, "")
        }
    }

    private fun consent(ask: Ask) {
        asking = ask
        val manager = getSystemService(MediaProjectionManager::class.java)
        try {
            projection.launch(manager.createScreenCaptureIntent())
        } catch (_: ActivityNotFoundException) {
            asking = null
            RecordService.set(JSONObject().put("state", "failed").put("error", "This device has no screen recording."))
        }
    }

    inner class Bridge {
        @JavascriptInterface
        fun record(mic: Boolean, title: String, screen: Boolean, camera: String) = runOnUiThread {
            if (web?.url?.let { ours(Uri.parse(it)) } != true) return@runOnUiThread
            if (RecordService.state().optString("state") == "recording") return@runOnUiThread
            val ask = Ask(mic, title, screen, camera.takeIf { it == "front" || it == "back" }.orEmpty())
            val wanted = listOfNotNull(
                Manifest.permission.POST_NOTIFICATIONS,
                if (ask.mic) Manifest.permission.RECORD_AUDIO else null,
                if (ask.camera.isNotEmpty()) Manifest.permission.CAMERA else null,
            ).filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (wanted.isEmpty()) {
                go(ask)
            } else {
                asking = ask
                permissions.launch(wanted.toTypedArray())
            }
        }

        @JavascriptInterface
        fun stopRecording() = runOnUiThread { RecordService.stop(this@MainActivity) }

        @JavascriptInterface
        fun save(token: String, path: String, name: String, mime: String) = runOnUiThread {
            val file = Files.inside(this@MainActivity, path)
            if (web?.url?.let { ours(Uri.parse(it)) } != true || file == null) {
                done(token, "")
                return@runOnUiThread
            }
            ask(file, name.ifBlank { file.name }, mime, token)
        }

        @JavascriptInterface
        fun saveRecording(token: String, id: String, file: String, name: String) = runOnUiThread {
            val media = app.library.media(id, file)
            if (media == null) { done(token, ""); return@runOnUiThread }
            ask(media, name.ifBlank { media.name }, Engine.type(media.name), token)
        }

        @JavascriptInterface
        fun form(): String = this@MainActivity.form()
    }
}
