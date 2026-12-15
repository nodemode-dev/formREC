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
