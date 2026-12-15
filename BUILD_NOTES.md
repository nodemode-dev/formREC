# FormREC build notes

What builds FormREC, where each output goes, and what was and was not run for the current version. Decisions and their
reasons are in the HASHOUT logs (`src/`, `web/`, `src-tauri/`, `setup/`, `android/`).

## Outputs

| Output | Built by | Notes |
| --- | --- | --- |
| `dist/` (server, CLI, MCP server, web client) | `npm ci`, `npm run build` | Node 22; `npm run check` type-checks both halves |
| `release-dist/formrec-[version]-[platform].zip`, the Windows installer | `setup/build_release --target [triple]` | FormCompiler runs it on each desktop runner; see `src-tauri/HASHOUT_LOG.md` |
| `release-dist/formrec-[version]-android-arm64.apk` | `setup/build_android [version]` | Java 17, the Android SDK (`ANDROID_SDK_ROOT`), Node 22; no NDK program, no FFmpeg, no Python |

The version is read from `src-tauri/tauri.conf.json` (FormCompiler's `apps/formrec.json`); the release commit moves
`package.json`, both `package-lock.json` fields, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and its
`Cargo.lock` entry, `extension/manifest.json`, the README badges, the CHANGELOG heading and the HASHOUT current build
lines together. The Android `versionName` follows the Tauri config and `versionCode` is major x 1000000 + minor x 1000
+ patch.

## Android (0.15.0)

- Group D of the suite plan: the window plus the parts that can run on Android. Node cannot run inside an Android app
  and the Rust here is the desktop shell only, so the APK carries the web client as assets and a Kotlin engine
  (`android/HASHOUT_LOG.md`). `cargo` for `aarch64-linux-android` does not apply: no Rust runs on Android in FormREC.
- AGP 8.13.2, Kotlin 2.2.21, Gradle 8.14.3, `compileSdk` and `targetSdk` 35, `minSdk` 34, `arm64-v8a`.
- Signing: `FORMAI_ANDROID_KEYSTORE`, `FORMAI_ANDROID_KEYSTORE_PASSWORD`, `FORMAI_ANDROID_KEY_ALIAS`,
  `FORMAI_ANDROID_KEY_PASSWORD` for the release key; the debug key otherwise. With debug keys the engine provider
  (CONTRACTS.md C9) answers no other Form app.
- `android/staged/` holds the staged assets and is ignored by git.
- FormSlot is not bundled in FormREC's APK (CONTRACTS.md C8), so no GPL notice applies to it.
- `apps/android` (the older phone companion) has the same application id, `ai.nodemode.formrec`; a device holds one or
  the other. Its tests (`tests/phone-android-e2e.test.ts`) are unchanged.

## Run for 0.15.0 in the sprint workspace

- `npm run check`, `npm run build`: clean.
- `npx vitest run tests/agents.test.ts` (the test whose expectation changed with the skill placeholders): passes.
- `node scripts/agents.mjs sync --check`: in step, 129 tools.
- `formrec mcp` over stdio: `initialize` answered (server `formrec`, protocol 2025-06-18), `tools/list` 129 tools.
- `cd android && ./gradlew --no-daemon :app:compileReleaseKotlin`: built.
- `rustfmt --check` on the changed Rust files: clean.

Not run here: `cargo check` of `src-tauri` (the workspace has no GTK or WebKitGTK development files); the APK (built by
FormCompiler); the full vitest suite (needs Playwright's Chromium); a real Android 14 device (consent, the foreground
service, the save sheet, Termux).
