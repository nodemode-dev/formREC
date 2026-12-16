# FormREC for Android

The FormREC app for Android 14 and later (API 34, arm64-v8a), `ai.nodemode.formrec`: the desktop's own window in an
Android WebView, with an engine in the app and Android's own screen recording.

- **The window.** `setup/build_android` builds the web client (`npm run build`) and stages `dist/web` as the APK's
  assets. `MainActivity.kt` opens it from the engine on `127.0.0.1` and sets `window.__FORM_PLATFORM__` (`os`
  `android`, `form` `desktop` at 1024dp or wider with a pointer, `tablet` at 600dp or wider, `phone` otherwise) before
  the first script. The full menu row shows on every form factor and scrolls sideways when the window is narrow.
- **The engine.** FormREC's desktop engine is Node, which cannot run inside an Android app, so `Engine.kt` serves the
  window and the routes it uses here: the library (`Library.kt`, the desktop's folder format), a recording's media
  with ranges, screen takes, the providers and Ask (`Providers.kt`), the agent dock's Termux and Ollama entries, and the
  save sheet's staging. Every `/api` route needs the run's token; only `127.0.0.1` and `localhost` are answered.
- **Screen takes.** The Studio on Android is one panel: a title, the microphone switch, Record and Stop. Android's
  consent screen is shown for every take (`MediaProjectionManager.createScreenCaptureIntent`); `RecordService.kt` is a
  foreground service of type `mediaProjection`, and `microphone` too when the microphone is recorded (after the
  `RECORD_AUDIO` permission), with a notification and a Stop action. `ScreenEncoder.kt` encodes H.264 and AAC with
  MediaCodec into an MP4 with MediaMuxer, saved into the library. No FFmpeg is needed.
- **Saving.** Every save goes through the system's save sheet (`ACTION_CREATE_DOCUMENT`): File, Save to This Device,
  any download link in the window, and any file the window makes.
- **Opening.** Another app can hand FormREC an MP4 or WebM (VIEW or SEND, `content:` only, copied with a size cap); it
  becomes a recording.
- **Keys.** `SecretKey.kt` (shared, unchanged except the package) unwraps the data key from the Android Keystore; if
  that fails the engine does not start and the message says why. `FormSecrets.kt` is the shared key store's Android
  branch (`form_secrets.py`) in Kotlin: `secrets.sealed` in the app's data folder, AES-256-GCM, never a key file.
- **Agents.** `Termux.kt` (shared) asks Termux which of `claude`, `codex`, `opencode` and `grok` it has; the dock lists
  only those and starts them through Termux, or explains the two setup steps. Ollama is listed when a server answers
  at the Ollama provider's address. Ask uses the chosen provider.
- **Other Form apps.** `EngineProvider.kt` (shared) answers `content://ai.nodemode.formrec.engine/engine` for apps
  signed with the same key, while the engine runs. FormREC's MCP server is part of the desktop engine, so the `mcp`
  column is empty here.

- **Camera takes.** `CameraSource.kt` opens the front or back camera with Camera2 and draws into the same encoder
  (`ScreenEncoder.kt` with `attach`), alone or beside a screen take as `track-camera.mp4`, the host's camera track the
  player shows as the bubble. The service adds the `camera` foreground type and `CAMERA` is asked when needed.
- **Effects.** The window's camera effects (WebGL2) run in the WebView: `onPermissionRequest` grants the page's
  camera and microphone after Android's permissions, and "The camera with your effects" records through the studio's
  pipeline with MediaRecorder, uploaded to `POST /api/android/upload`. The bubble layout and the Noise filter setting
  are kept per recording (`/api/effects/...`); RNNoise runs in the window.
- **Transcripts.** `web/src/android-whisper.ts` runs Whisper base with transformers.js on onnxruntime-web (WebGPU, else
  WebAssembly), staged at `/vendor/transformers/` by `setup/build_android`; the model downloads once after the person
  agrees. The engine keeps `transcript.json`, `.txt`, `.vtt` and `.srt` beside the recording, and Ask reads them.

- **Edit and export.** `Editor.kt` answers the window's editor in the desktop's `/api/edit` shapes: trim, delete,
  split, cut-source, move, remove and revert, as versions in `edit.json`. Export writes `edit-v[n]-[height]p.mp4`:
  samples copied with MediaExtractor and MediaMuxer when every span starts on a key frame, otherwise H.264 decoded
  straight into the encoder's surface (frames outside the spans dropped) and the sound cut to the sample and encoded
  to AAC. The file goes out through the save sheet.

What stays on the desktop, in the app's own words: guests (the HTTPS guest listener and its pairing run in the Node
engine), Live (RTMP through FFmpeg), the editor's other tools (clips, music, frame, noise, replaced speech, burnt-in
captions, the composed bubble, WebM, GIF and sound exports: FFmpeg), walkthroughs an agent records in a headless
Chromium, and the MCP server.

## Build

    export ANDROID_SDK_ROOT=/opt/android
    setup/build_android            # release-dist/formrec-<version>-android-arm64.apk

Signed with the release key when `FORMAI_ANDROID_KEYSTORE`, `FORMAI_ANDROID_KEYSTORE_PASSWORD`,
`FORMAI_ANDROID_KEY_ALIAS` and `FORMAI_ANDROID_KEY_PASSWORD` are set, with the debug key otherwise. AGP 8.13.2,
Kotlin 2.2.21, Gradle 8.14.3, Java 17, `compileSdk` and `targetSdk` 35, `minSdk` 34.

`apps/android` is the older companion that sends a phone's screen to a FormREC on a computer; from 0.15.0 its
application id is `ai.nodemode.formrec.companion` (label FormREC Companion), so both install side by side.
