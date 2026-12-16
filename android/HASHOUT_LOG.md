# android HASHOUT log

The Android shell's decisions and why, newest last. Read before changing `android/` or `setup/build_android`.

## v0.15.0 | the engine is Kotlin, in the app {#kotlin-engine}

- refers-to: app/src/main/java/ai/nodemode/formrec/Engine.kt, Library.kt, Providers.kt
- logged: v0.15.0 | 2026-12-15 18:20 EST

FormREC is group D (CONTRACTS.md C5): the frontend plus the Rust parts that run on Android. Its engine is a Node 22
program, and an app that targets API 29 or newer cannot run a program it did not ship in jniLibs; there is no Node
build for `aarch64-linux-android` in formai-binaries, and building one here is out of reach. The Rust in this repo is
the Tauri desktop shell only, which has no Android part. So the window comes from the desktop's own web client, and a
small Kotlin server in the app answers what that window needs on Android, in the desktop's shapes: the library in the
same folder format, media with ranges, the AI settings and Ask, the dock's Termux and Ollama entries. A route the
desktop has and Android does not answers 404 with "This is not on Android: FormREC's desktop app has it."

## v0.15.0 | screen takes with MediaCodec, not MediaRecorder or FFmpeg {#mediacodec}

- refers-to: ScreenEncoder.kt, RecordService.kt, MainActivity.kt `consent`
- logged: v0.15.0 | 2026-12-15 18:20 EST

H.264 from the projection's surface and AAC from AudioRecord, muxed with MediaMuxer, so the APK ships no FFmpeg and
no LGPL program. The muxer starts when every expected track has its format and the video encoder is then asked for a
key frame, so the file starts on one. Consent is asked for every take: the projection's result intent is handed to the
service once and never kept. The service enters the foreground (type mediaProjection, plus microphone only when the
microphone is recorded) before `getMediaProjection`, and registers its callback before the virtual display, as
Android 14 requires.

## v0.15.0 | the key store in the engine's language {#form-secrets}

- refers-to: FormSecrets.kt, SecretKey.kt
- logged: v0.15.0 | 2026-12-15 18:20 EST

`form_secrets.py` and the desktop's `src/store/form-secrets.ts` keep keys in the keychain first, else in
`secrets.sealed`. On Android the engine is Kotlin, so `FormSecrets.kt` is that store's Android branch, function for
function: the same file format (FSS1, 12-byte nonce, AES-256-GCM, additional data `form-secrets:formrec`, a JSON map),
sealed with the data key `SecretKey.kt` unwraps from the Android Keystore. There is no key file. A file that does not
open is reported and never written over; a write that fails leaves the old file. `SecretKeyError` stops the engine
start and its message is shown as it is.

## v0.15.0 | cleartext for Ollama on the network {#cleartext}

- refers-to: res/xml/network_security_config.xml, Providers.kt `send`
- logged: v0.15.0 | 2026-12-15 18:20 EST

Ollama and LM Studio are reached by any address on Android (C2), usually `http://` on another computer on the same
network, so cleartext is allowed. A provider key is still sent only over https or to this device; Ollama needs none.

## v0.15.0 | camera takes with Camera2 {#camera}

- refers-to: CameraSource.kt, ScreenEncoder.kt (`attach`, `fixed`, `orientation`), RecordService.kt `begin` `finish`, Library.kt `save`
- logged: v0.15.0 | 2026-12-15 18:45 EST

Camera2 rather than CameraX: a service has no LifecycleOwner, and Camera2 needs no new dependency. The camera draws into
the same H.264 encoder's input surface; the sensor's orientation goes into the MP4 as its rotation hint. With the
screen and the camera together the take has two files (`track-screen.mp4` with the microphone, `track-camera.mp4`
without), both at offset 0, and the camera is the host's camera track, which the player already draws as the bubble
over a screen picture. The foreground types are exactly the sources in use. A camera that fails mid-take ends the take
and keeps what was recorded.

## v0.15.0 | effects and transcripts in the window {#window-features}

- refers-to: MainActivity.kt `onPermissionRequest`, Engine.kt `upload` `effects` and the transcripts routes, Library.kt `saveTranscript`, ../web/src/android.ts `recordInWindow`, ../web/src/android-whisper.ts, ../setup/android-web-vendor.sha256
- logged: v0.15.0 | 2026-12-15 18:45 EST

The camera effects are WebGL2 work on a getUserMedia stream (web/src/effects-pipeline.ts), so on Android they run in
the WebView, and a take with them is recorded there with MediaRecorder (WebM) and handed to the engine; the native
camera take stays for a plain camera, where MediaCodec is lighter. Transcripts use Whisper base through transformers.js
on onnxruntime-web, WebGPU when an adapter answers, else single-threaded WebAssembly (the page is not cross-origin
isolated, so no threads). The two libraries come from the npm registry at build time, pinned by SHA-256; the model
comes from huggingface.co once, after the person agrees, and stays in the window's cache. The engine keeps the
transcript in the desktop's shape, writes the TXT, VTT and SRT files the panel offers, and feeds Ask up to 4,000
characters a recording and 60,000 in all.

## v0.15.0 | trim, cuts and MP4 export without FFmpeg {#editor}

- refers-to: Editor.kt, Engine.kt `edit`, Library.kt `MEDIA`
- logged: v0.15.0 | 2026-12-15 18:55 EST

The window's editor already speaks `/api/edit`, so Editor.kt answers those shapes with the operations of
src/features/edit/ops.ts for the recording's own timeline, and refuses the rest in one sentence. Export copies samples
when every span begins on a key frame (a cut there loses nothing); otherwise it encodes again: the decoder renders each
kept frame into the H.264 encoder's input surface with its new time, which also scales to the chosen height, and the
sound is decoded to PCM, cut to the sample and encoded to AAC. The two encoded files are then muxed into one MP4 and
the temporary files removed. It exports the main picture; composing the camera bubble into the file stays with FFmpeg
on the desktop.

## v0.15.0 | what stays on the desktop {#desktop-only}

- refers-to: ../README.md (Android)
- logged: v0.15.0 | 2026-12-15 18:45 EST

Guests join through the desktop engine's HTTPS guest listener on the local network (its certificate, pairing codes,
device cookies and the take's track uploads), which this Kotlin engine does not have; Live publishes to RTMP through
FFmpeg and a loopback key forwarder, and no FFmpeg ships here; the editor's tools beyond trim and cuts (clips, music,
frame, noise, replaced speech, burnt-in captions, the composed bubble, WebM, GIF and sound exports) render with FFmpeg; agent
walkthroughs drive a headless Chromium through Playwright; the MCP server is part of the Node engine. Each says so in
the window when it is reached.
