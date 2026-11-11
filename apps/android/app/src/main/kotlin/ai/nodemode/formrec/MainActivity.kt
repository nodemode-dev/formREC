package ai.nodemode.formrec

import android.Manifest
import android.app.Activity
import android.content.Context
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        UploadQueue.schedule(this)
        setContent { MaterialTheme { AppScreen() } }
    }
}

@Composable
private fun AppScreen() {
    val context = androidx.compose.ui.platform.LocalContext.current
    var pairing by remember { mutableStateOf(Settings.pairing(context)) }
    Column(Modifier.fillMaxSize().padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("FormRec", style = MaterialTheme.typography.headlineMedium)
        val current = pairing
        if (current == null) PairingScreen { pairing = it; Settings.savePairing(context, it) }
        else RecordScreen(current) { pairing = null; Settings.savePairing(context, null) }
    }
}

/** Pairing in two steps, so the code is never sent to a computer the person has not recognised (apps/mobile-api.md, 1). */
@Composable
private fun PairingScreen(onPaired: (Pairing) -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var link by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var name by remember { mutableStateOf(android.os.Build.MODEL) }
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<Pair<PairingLink, String>?>(null) }

    val target = confirm
    if (target == null) {
        Text("On your computer open FormRec, Home, Record from your phone, and turn it on. Scan the QR code, or paste the link.")
        OutlinedTextField(link, { link = it }, Modifier.fillMaxWidth(), label = { Text("Link") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
        OutlinedTextField(code, { code = it }, Modifier.fillMaxWidth(), label = { Text("Six-digit code (if the link has none)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("Name for this phone") }, singleLine = true)
        OutlinedButton({ scan(context) { link = it } }, Modifier.fillMaxWidth()) { Text("Scan the QR code") }
        Button(
            onClick = {
                val parsed = PairingLink.parse(link, code) ?: return@Button
                busy = true; message = ""
                scope.launch {
                    runCatching { withContext(Dispatchers.IO) { FormRecClient(parsed.host, parsed.port, null).observeFingerprint() } }
                        .onSuccess { confirm = parsed to it }
                        .onFailure { message = it.message ?: "Could not reach the computer." }
                    busy = false
                }
            },
            Modifier.fillMaxWidth(),
            enabled = !busy && PairingLink.parse(link, code) != null,
        ) { Text("Continue") }
    } else {
        val (parsed, fingerprint) = target
        Text("Is this your computer?", style = MaterialTheme.typography.titleMedium)
        Text("${parsed.host}:${parsed.port}")
        Text("Its certificate's fingerprint must match the one FormRec shows on your computer (Settings, Phone; the Studio's guest panel shows the start of it).")
        Text(fingerprint, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
        Button(
            onClick = {
                busy = true
                scope.launch {
                    // From here on only the confirmed certificate is trusted.
                    runCatching { withContext(Dispatchers.IO) { FormRecClient(parsed.host, parsed.port, fingerprint).pair(parsed.code, name.ifBlank { "Android" }) } }
                        .onSuccess { onPaired(Pairing(parsed.host, parsed.port, fingerprint, it, name.ifBlank { "Android" })) }
                        .onFailure { message = it.message ?: "Pairing did not work."; confirm = null }
                    busy = false
                }
            },
            Modifier.fillMaxWidth(),
            enabled = !busy,
        ) { Text("They match: pair") }
        OutlinedButton({ confirm = null; message = "" }, Modifier.fillMaxWidth()) { Text("Cancel") }
    }
    if (message.isNotEmpty()) Text(message, color = MaterialTheme.colorScheme.error)
}

/** The Google code scanner needs no camera permission and no scanning code of ours. */
private fun scan(context: Context, onLink: (String) -> Unit) {
    val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
    val scanner = GmsBarcodeScanning.getClient(context, options)
    scanner.startScan().addOnSuccessListener { barcode -> barcode.rawValue?.let(onLink) }
}

@Composable
private fun RecordScreen(pairing: Pairing, onUnpair: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val state by CaptureService.state.collectAsStateWithLifecycle()
    var microphone by remember { mutableStateOf(true) }
    var last by remember { mutableStateOf(Settings.lastResult(context)) }

    // Android 14 and later: every recording asks for the screen again, and the result works once.
    val consent = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) CaptureService.start(context, result.resultCode, data, microphone)
    }
    val permissions = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        // The microphone may be refused: the recording is then silent. Notifications may be refused: the controls are then in the app.
        consent.launch(context.getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent())
    }

    when (state) {
        CaptureState.Idle -> {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(microphone, { microphone = it })
                Text("Record my voice")
            }
            Button(
                onClick = {
                    last = null
                    // POST_NOTIFICATIONS exists from Android 13; asking for it earlier only returns "denied".
                    val asked = if (android.os.Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS) else arrayOf(Manifest.permission.RECORD_AUDIO)
                    permissions.launch(asked)
                },
                Modifier.fillMaxWidth(),
            ) { Text("Record screen") }
            Text("A countdown from 3 starts when you agree. Pause and stop are in the notification, which is not part of the recording. The recording goes straight to your computer.", style = MaterialTheme.typography.bodySmall)
        }
        is CaptureState.Countdown -> Text("Starting in ${(state as CaptureState.Countdown).seconds}. Switch to what you want to show.")
        CaptureState.Recording -> Text("Recording. Pause or stop from the notification.")
        CaptureState.Paused -> Text("Paused. Resume or stop from the notification.")
    }

    val result = last ?: Settings.lastResult(context)
    if (result != null && state == CaptureState.Idle) {
        Text(if (result.error != null) "Last recording: ${result.error}" else "Sent: ${result.title}", color = if (result.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
    }
    Text("Paired with ${pairing.host}:${pairing.port}", style = MaterialTheme.typography.bodySmall)
    Text(pairing.fingerprint.take(23) + "...", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    OutlinedButton(onUnpair, Modifier.fillMaxWidth()) { Text("Pair with another computer") }
}
