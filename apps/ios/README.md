# FormREC for iOS

A SwiftUI app and a ReplayKit Broadcast Upload Extension that record the iPhone's screen into the FormREC on your
computer, over your own network. The wire contract is `apps/mobile-api.md`; the server half is
`src/features/phone/native.ts`.

## Layout

- `FormRec/` the app (pairing, QR scanner, broadcast picker). Needs Xcode.
- `FormRecBroadcast/` the broadcast upload extension. Needs Xcode and a device.
- `Shared/` code both targets compile:
  - platform independent, also built by the Swift package: `PairingLink.swift`, `FormRecClient.swift` (the client with
    the pinned certificate), `ChunkUploader.swift`, `PendingUploads.swift`, `SharedSettings.swift`;
  - Apple only, not in the package: `SegmentWriter.swift` (AVFoundation).
- `FormRecTests/` the Xcode unit tests (`PairingLinkTests.swift` is also run by the package).
- `project.yml` the XcodeGen spec (`xcodegen generate` makes `FormRec.xcodeproj`).
- `Package.swift` a SwiftPM package over the platform-independent files of `Shared/`, named by path: nothing moved, so
  the Xcode project keeps compiling the same folder.
- `LinuxSupport/` a portable SHA-256 used only where CryptoKit does not exist (Linux).
- `Tests/FormRecSharedTests/` the package's tests.

## Building the app

`brew install xcodegen`, then in this folder `xcodegen generate` and open `FormRec.xcodeproj` with Xcode 16 or later.
Set `DEVELOPMENT_TEAM` and the bundle identifier prefix in `project.yml`. Real capture needs a device. The app and the
extension are built and released with FormREC.

## Swift on Linux

Install a toolchain from swift.org (signed; verify it with the keys at https://www.swift.org/keys/all-keys.asc as
https://www.swift.org/install/linux/ describes), for example Swift 6.4.2 for Ubuntu 24.04 under `/opt/swift`, then:

    export PATH=/opt/swift/usr/bin:$PATH
    cd apps/ios
    swift build
    swift test --skip RealServerTests         # unit tests: link, client shapes, uploader, pending queue, pin rule
    npx vitest run tests/phone-ios-e2e.test.ts   # starts a real FormREC and runs RealServerTests against it

`tests/phone-ios-e2e.test.ts` finds Swift through `FORMREC_SWIFT`, `/opt/swift/usr/bin/swift` or the PATH, and is
skipped with a message when there is none (or no ffmpeg, or no `unshare` with user and mount namespaces). It builds into
the system temp folder, not into the repository.

What is covered: the pairing link; every request the client makes, checked against `handler.ts` and `native.ts`; the
chunk uploader's order, retry after a failure, lost reply and fatal answer; the pending upload queue; the settings; and
against a real server, pairing by code, the chunk answers, a three-slice MP4 from `ChunkUploader` and a left-behind
spool finished by `PendingUploads`, both ending up in the library.

### Certificate pinning on Linux

On Apple platforms `FormRecClient` is the session's delegate and accepts only the certificate whose SHA-256 the person
confirmed. swift-corelibs-foundation (libcurl) gives a delegate no server trust object and exposes no pinning option, so
that delegate is compiled only where `Security` exists (`#if canImport(Security)`) and the pin is not enforced on the
wire on Linux. What is shared is tested directly: `PinPolicy.accepts` (the rule) and `fingerprint(ofDER:)` (the
format, checked against the fingerprint the real server reports for its certificate file). For the real-server run,
libcurl takes its trusted certificates from the system bundle and reads no environment variable for it, so the test
runs `swift test` in a private mount namespace (`unshare --map-root-user --mount`) where that bundle is the computer's
certificate: the client trusts exactly that certificate and nothing on the machine changes.

The Apple path (CryptoKit, `SecTrust`, `upload(for:from:)`, file protection) is the original code, unchanged in
behaviour, and has not been compiled here.
