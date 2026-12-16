# FormREC Companion for Android

The companion, `ai.nodemode.formrec.companion` (label FormREC Companion, from 0.15.0; it was `ai.nodemode.formrec`
before). FormREC for Android itself, the full app with the library and player, is `../../android`
(`ai.nodemode.formrec`); the two install side by side. The Kotlin package stays `ai.nodemode.formrec`.

A Kotlin app that records the phone's screen with MediaProjection (a foreground service of type `mediaProjection`,
`MediaRecorder` to MP4, a three-second countdown, pause and stop in the notification) and sends it to the paired FormREC
over the local network with WorkManager. The wire contract is `../mobile-api.md`; the server is
`src/features/phone/` (`native.ts`).

## Build and test

Needs a JDK 17 or later (built here with OpenJDK 21), the Android SDK with platform 35 and build-tools (AGP downloads
build-tools 34.0.0 itself), and network access to Google's Maven and Maven Central on the first run. Gradle is the
wrapper in this folder (Gradle 8.10.2, from services.gradle.org; Android Gradle Plugin 8.7.3, Kotlin 2.0.21).

    # once: the command-line tools from https://dl.google.com/android/repository/ (commandlinetools-linux-15859902_latest.zip)
    # unpacked to /opt/android-sdk/cmdline-tools/latest, then:
    yes | sdkmanager --licenses
    sdkmanager "platforms;android-35" "build-tools;35.0.0" "platform-tools"
    echo "sdk.dir=/opt/android-sdk" > local.properties        # or export ANDROID_HOME (not committed)

    ./gradlew --no-daemon :app:assembleDebug     # app/build/outputs/apk/debug/app-debug.apk
    ./gradlew --no-daemon :app:lintDebug
    ./gradlew --no-daemon :app:testDebugUnitTest

On a metered or rate-limited network the first run can fail with HTTP 429 from Maven Central, or "Failed to fetch maven
artifact" from Robolectric; run it again, the downloads are cached.

## What the tests cover (JVM, no device)

* `PairingLinkTest`, `ScreenRecorderTest`: the QR link and the encoder size.
* `NotificationsTest` (Robolectric): the pause, resume and stop actions are immutable service intents carrying
  `CaptureService`'s actions, the countdown can still be stopped, channels exist.
* `UploadQueueTest`: oldest first, progress kept across a read, a broken file skipped, removal frees the file,
  `enqueue` asks WorkManager for a unique job that needs the network.
* `SettingsTest`, `ScreenSizeAndManifestTest`: stored pairing and result; the screen size on Android 10; the service
  types and permissions in the merged manifest.
* `FormRecServerE2ETest`: the Kotlin client and `UploadWorker` against a real FormREC server: pairing by code with the
  certificate pinned (and a wrong fingerprint failing closed), the chunk answers (accepted, already held, ahead, not an
  MP4, unknown upload), a worker upload of a real two-slice MP4 into the library, a retry then success, resuming where
  the computer stopped, restarting when the computer forgot the upload, and an unrecoverable refusal being dropped. It is
  skipped unless the server's address is in the environment; `tests/phone-android-e2e.test.ts` (run by
  `npx vitest run tests/phone-android-e2e.test.ts`) starts the server, makes the MP4 with ffmpeg, runs this class through
  Gradle and checks the library. That vitest file is skipped with a message when there is no SDK (ANDROID_HOME or
  /opt/android-sdk), JDK or ffmpeg.

## On a device

The capture itself (`ScreenRecorder`, `CaptureService`, the consent screen, the Compose UI, the code scanner) needs a
device or an emulator with hardware acceleration, so the JVM tests above do not cover it. The app is built and released
with FormREC. The JVM tests send the `Origin` header through a system property because the JDK's `HttpURLConnection` drops
it; Android's does not.
