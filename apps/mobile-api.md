# The API the FormRec phone apps speak

Two native apps record the phone's screen into the FormRec on a person's computer, over their own network:
`apps/ios` (a ReplayKit Broadcast Upload Extension) and `apps/android` (MediaProjection). A browser can record a
phone's camera and microphone (and, on Android Chrome, the screen) without an app, through the phone page at
`/phone/`; the apps exist where the operating system requires one: iOS has no `getDisplayMedia`, and a web page cannot
record other apps or keep recording with the screen off. This file is the contract both apps implement and the server
(`src/features/phone/native.ts`, routed by `src/features/phone/handler.ts`) answers. The tests are
`tests/phone-pwa-server.test.ts`.

Everything is on the guest listener: HTTPS on this computer's addresses, default port 8771, on only while FormRec's
guests or phone switch is on (Home or Settings, Phone). Nothing leaves the network.

## 1. Finding the computer and trusting it

FormRec's Home and Settings, Phone, show a QR code. It encodes the phone page's link with a pairing code in the
fragment:

    https://192.168.1.20:8771/phone/#pair=123456

An app accepts that link by scanning it, by pasting it, or by typing the address, port and code. It reads `host`,
`port` and `code` from it; the fragment is never sent to a server.

The listener's certificate is self-signed (made for this computer's addresses, kept in `<data>/guests/`). An app
therefore pins it instead of trusting the system store:

1. On pairing the app connects accepting any certificate once, computes the SHA-256 of the leaf certificate's DER
   bytes and shows it as colon-separated upper-case hex, the form FormRec shows next to "Certificate" in the Studio
   guest panel (its first 23 characters) and gives in full in `GET /api/phone` (`fingerprint`, behind the run's token).
2. The person confirms the two match. The app stores the fingerprint with the address.
3. Every later request, including the broadcast extension's and the service's, accepts only a certificate with that
   fingerprint, whatever the host name says. A changed certificate (the computer's address changed) fails closed and
   sends the person back to pairing.

## 2. Pairing

    POST /api/pair
    Origin: https://192.168.1.20:8771
    Content-Type: application/json

    { "code": "123456", "name": "Maya's iPhone" }

`201` with `Set-Cookie: __Host-formrec_device=<token>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=...` and
`{ "device": { "id", "name" } }`. The code lasts five minutes and works once. `400` and `429` carry `{ "error" }` in
words for the person.

The app keeps the `name=value` pair from `Set-Cookie` and sends it back as `Cookie: __Host-formrec_device=<token>` on
every request below (it does not rely on a cookie jar: the extension and the service are separate processes). The cookie
is the device's identity: an upload belongs to the device that started it and no other device can read, extend or
discard it (`404`). `401` means the device is unknown: pair again.

Every `POST` must carry an `Origin` header equal to `https://<host>:<port>` (the listener refuses cross-site posts,
`403`). Browsers add it; native clients set it themselves.

`GET /phone/api/me` answers `{ device, now, takes }` and is the cheap way to check that pairing still holds.

## 3. Uploading a recording

A native recording is **one MP4 file** (H.264 video, AAC audio, up to two audio tracks) sent as an ordered byte
stream in chunks. Two shapes are accepted, because the bytes only have to concatenate into the file:

* **Fragmented MP4, sent while recording** (iOS): the initialization segment (`ftyp` and an empty `moov`) first, then
  each fragment (`moof` and `mdat`) as it is produced. ReplayKit's extension gets these from `AVAssetWriter` with
  `outputFileTypeProfile = .mpeg4AppleHLS` through `AVAssetWriterDelegate`.
* **A finished MP4, sliced after the stop** (Android): `MediaRecorder` writes the `moov` box when it stops, so the
  file is cut into fixed slices (4 MiB) and sent in order.

Routes, under `/phone/api/native` (all need the cookie):

| Route | Body | Answer |
| --- | --- | --- |
| `POST /uploads` | `{ "mode": "screen" \| "camera" \| "audio", "title"?: string, "source"?: "ios-broadcast" \| "android-projection" \| "other" }` | `201 { id, next: 0, chunkLimit, now }` |
| `GET /uploads/:id` | | `{ id, state: "receiving" \| "complete", next, bytes, recording? }` |
| `POST /uploads/:id/chunks?seq=n` | the raw bytes (any content type), at most `chunkLimit` (16 MiB) | `{ accepted, next, bytes }` |
| `POST /uploads/:id/complete` | `{ "title"?: string, "durationMs"?: number }` | `{ id, title, durationMs }`: the library recording |
| `POST /uploads/:id/discard` | | `{ discarded: id }` |

Chunk rules (the same as a browser take's):

* `seq` starts at 0 and goes up by one. Chunk `n` is accepted only when the computer holds exactly `n` chunks.
* A chunk the computer already holds (`seq` below its count) is acknowledged and ignored: `{ accepted: false, next }`.
  After a lost reply the app sends it again and learns where the computer is.
* A chunk ahead of the count is refused: `409 { error, next }`. The app resumes from `next` (or asks
  `GET /uploads/:id`).
* The first chunk must start an MP4: bytes 4 to 8 of the file are `ftyp`. Otherwise `415 { final: true }` and nothing is
  kept.
* `429` means too many chunks in flight or too many unfinished uploads (a phone may keep three): wait, or finish or
  discard one. `5xx` and network errors are retried with a growing wait. `413 { final: true }` and `409 { final: true }`
  are not retried.
* Chunks may be any size up to `chunkLimit`. Fragments of about two seconds (iOS) or 4 MiB slices (Android) are right.
  The broadcast extension has about 50 MB of memory: it never holds more than a few fragments.

`complete` reads the whole file once, mixes an iOS broadcast's two audio tracks (the app's sound and the microphone)
into one with FFmpeg when FFmpeg is installed, and hands the file to the library's importer
(`src/features/library/media.ts` `importVideo`): remuxed to `library-import.mp4` with the index at the front, probed
for length and picture size, saved as a new recording (mode `audio` when the file has no picture). A saved recording
is never overwritten: completing again answers the recording it already made. The recording gets a `phone.json` with
the device and `source: "native"`; it appears in the library at once.

`durationMs` is optional: the importer measures the file when FFprobe is installed.

## 4. What an app does when the network drops

The app keeps every chunk until the computer confirms it (a file on the phone), retries with a growing wait (300 ms
doubling to 5 s), and after any failure asks `GET /uploads/:id` for `next` before sending again. The upload's id is
stored with the chunk spool, so an app that is killed and opened again carries on from where the computer stopped. The
broadcast extension spools in its App Group container; the Android app queues in a WorkManager job.

## 5. Limits that are part of the contract

* One upload is at most 4 GiB (the library's upload limit); a chunk at most 16 MiB.
* A phone may hold three unfinished uploads.
* Unfinished uploads stay in `<data>/phone/native/<id>/` until completed or discarded.
* Cookies are the device's only credential; the listener serves no library, no recordings and no host controls.

## 6. Building the apps (not built here)

The iOS app could not be built on the machine that made it (no Xcode); its platform-independent Shared code builds and is tested with Swift on Linux (`apps/ios/README.md`). The Android app was built, linted and unit-tested (see
`apps/android/README.md`); neither app has been run on a device.

* iOS: `brew install xcodegen`, then in `apps/ios` run `xcodegen generate` and open `FormRec.xcodeproj` with Xcode 16 or
  later. Set `DEVELOPMENT_TEAM` and the bundle identifier prefix in `project.yml` (`options.bundleIdPrefix`, and the App
  Group `group.<prefix>.formrec` in both entitlements files). A Broadcast Upload Extension cannot run in the Simulator
  with real capture; use a device.
* Android: Android Studio Ladybug or later, JDK 17. In `apps/android` run `./gradlew :app:assembleDebug` (the
  Gradle wrapper is kept in the repository). Minimum Android 10 (API 29, for audio playback capture
  and `MediaProjection` foreground service rules), target 35.

## 7. Documentation the apps follow

* ReplayKit, `RPBroadcastSampleHandler`: https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler
* ReplayKit, `RPSystemBroadcastPickerView`: https://developer.apple.com/documentation/replaykit/rpsystembroadcastpickerview
* `AVAssetWriterDelegate` segment output: https://developer.apple.com/documentation/avfoundation/avassetwriterdelegate
* App Groups: https://developer.apple.com/documentation/xcode/configuring-app-groups
* Android, "Media projection": https://developer.android.com/media/grow/media-projection
* Android, foreground service types (`mediaProjection`, `microphone`): https://developer.android.com/develop/background-work/services/fgs/service-types
* Android, `MediaRecorder`: https://developer.android.com/reference/android/media/MediaRecorder
* Android, WorkManager: https://developer.android.com/topic/libraries/architecture/workmanager
* Android, Google code scanner: https://developers.google.com/ml-kit/vision/barcode-scanning/code-scanner
* XcodeGen project spec: https://github.com/yonaskolb/XcodeGen/blob/master/Docs/ProjectSpec.md
