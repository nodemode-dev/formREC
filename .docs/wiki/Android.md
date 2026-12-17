# Android

FormREC for Android (from v0.15.0, `ai.nodemode.formrec`) runs the desktop's own window in an Android WebView, with an engine inside the app and Android's own screen recording. Unlike most Form apps it carries **no Chaquopy and no Python**: FormREC's desktop engine is Node, which cannot run inside an Android app, so `Engine.kt` is a small Kotlin server that answers the routes the Android window uses. It needs Android 14 or later on 64-bit ARM. The Android app is **in testing**: formcompiler's experimental Android job builds it and the release index lists `formrec-0.15.1-android-arm64.apk`, but nobody has checked it on a physical device. `android/README.md` and `android/HASHOUT_LOG.md` are the shell's own notes.

## Layout

| Path | What lives there |
| --- | --- |
| `android/app/src/main/java/ai/nodemode/formrec/MainActivity.kt` | the WebView, the form factor, permissions, opening files, the save sheet (ACTION_CREATE_DOCUMENT) |
| `android/app/src/main/java/ai/nodemode/formrec/Engine.kt` | the Kotlin engine on 127.0.0.1: info, recordings and media, screen takes, uploads, effects, the editor, transcripts, providers and Ask, the dock's agents. Every other route answers "This is not on Android: FormREC's desktop app has it." |
| `android/app/src/main/java/ai/nodemode/formrec/Library.kt` | the library, in the desktop's folder format |
| `android/app/src/main/java/ai/nodemode/formrec/RecordService.kt` | the foreground service (type `mediaProjection`, plus `microphone` and `camera` when used) with a notification and a Stop action |
| `android/app/src/main/java/ai/nodemode/formrec/ScreenEncoder.kt`, `CameraSource.kt` | H.264 and AAC with MediaCodec into MP4 with MediaMuxer; the front or back camera with Camera2 |
| `android/app/src/main/java/ai/nodemode/formrec/Editor.kt` | trim, delete, split, cut-source, move, remove and revert as versions; MP4 export without FFmpeg |
| `android/app/src/main/java/ai/nodemode/formrec/Providers.kt`, `FormSecrets.kt`, `SecretKey.kt` | providers and Ask; the shared key store in Kotlin; the Keystore-wrapped data key |
| `android/app/src/main/java/ai/nodemode/formrec/Termux.kt`, `EngineProvider.kt` | the family's Termux bridge and engine discovery for other Form apps |
| `android/app/build.gradle.kts` | minSdk 34, targetSdk 35, `arm64-v8a` only |
| `setup/build_android`, `setup/android-web-vendor.sha256` | the build; the pinned transformers.js and onnxruntime-web files for transcripts |
| `web/src/android.ts`, `web/src/android-whisper.ts` | the window's Android branch; Whisper in the window |
| `apps/android/` | the older FormREC Companion (`ai.nodemode.formrec.companion`), a different app |

## How the APK is built

```sh
export ANDROID_SDK_ROOT=/opt/android
setup/build_android            # release-dist/formrec-<version>-android-arm64.apk
```

It needs Java 17, the Android SDK (`ANDROID_SDK_ROOT` or `ANDROID_HOME`) and Node 22 with npm. Three steps: the window (`npm run build`), the window and its notices staged as the APK's assets (with transformers.js and onnxruntime-web fetched and checked against `setup/android-web-vendor.sha256`), then Gradle. The version defaults to `src-tauri/tauri.conf.json`'s. It carries no native program in `jniLibs` and fetches nothing from formai-binaries. Signed with the release key when `FORMAI_ANDROID_KEYSTORE`, `FORMAI_ANDROID_KEYSTORE_PASSWORD`, `FORMAI_ANDROID_KEY_ALIAS` and `FORMAI_ANDROID_KEY_PASSWORD` are set, with the debug key otherwise.

In a release, formcompiler's `android` extra (experimental) runs `setup/build_android "$FORMCOMPILER_VERSION"` on ubuntu-24.04 with Java 17. A failed experimental extra does not block the desktop release. There is no Android workflow in this repository; the full-suite workflow fetches Robolectric's Android jar for the Kotlin tests.

## What works and what does not

| Works (as the code is written; untested on a device) | Desktop only |
| --- | --- |
| Screen, front or back camera, screen with the camera bubble, the camera with effects | Guests (the HTTPS guest listener runs in the Node engine) |
| The library and the player; videos shared in (MP4, WebM, `content:` only, size-capped) | Live (RTMP through FFmpeg) |
| Effects in the window (WebGL2); the bubble layout and the Noise filter | The editor's other tools: clips, music, frame, noise reduction, replaced speech, burnt-in captions, the composed bubble, WebM, GIF and sound exports |
| Transcripts with Whisper base on transformers.js (WebGPU, else WebAssembly) | Agent walkthroughs in a headless Chromium |
| Trim, cuts, split, versions, MP4 export | The MCP server (so the engine provider's `mcp` column is empty) |
| Providers and Ask; the dock's Termux agents and Ollama | Sharing, comments, the relay, team settings |

## Saving

Every save goes through the system's save sheet, ACTION_CREATE_DOCUMENT: File, Save to This Device, any download link in the window, the editor's export, and any file the window makes. The engine stages the file and `MainActivity.kt` hands it to the sheet.

## The contract

1. `Termux.kt`, `EngineProvider.kt` and `SecretKey.kt` are the family's shared files; change only their package line.
2. Every `/api` route needs the run's token; only `127.0.0.1` and `localhost` are answered.
3. A route the Android engine does not serve answers the "not on Android" sentence, never a silent failure.
4. Engine routes answer in the desktop's shapes (`/api/edit`, `/api/recordings`), so the window has one code path.

## Related

[[Architecture]] · [[Manual-Android-and-Touch]] · [[Releasing]]
