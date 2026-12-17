# Releasing

FormREC builds nothing for release in its own repository. formcompiler (nodemode-dev/formcompiler) builds, signs and drafts every release from its registry entry for FormREC (apps/formrec.json in formcompiler), and its publishing pipeline feeds the download store and the download index at formai.tools. This repository's job is to land a version bump on main with CI green.

## The release flow

1. **The work** lands on main through pull requests, each merged with a merge commit ([[Development-Workflow]]).
2. **The release commit** is last in its pull request: `chore(release): X.Y.Z`. It moves every version site together (below) and adds the release's section to `CHANGELOG.md`. `tests/version-sites.test.ts` checks the sites agree.
3. **The pull request.** The owner's `fpush` (or `formpr`) signs the commits, opens the pull request and merges it with a merge commit when CI passes.
4. **The build.** The owner runs `formai-build`, which creates or moves `compile_vX.Y.Z` to main's head and starts formcompiler. Nobody pushes a `compile_v*` branch by hand.
5. **The gate.** formcompiler waits for CI on that commit and checks the version against `src-tauri/tauri.conf.json`.
6. **The builds.** On each platform's own runner, `setup/build_release --target <triple>`: `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-pc-windows-msvc` (in Git Bash) and `x86_64-unknown-linux-gnu` (on Ubuntu 22.04). Each writes `formrec-<version>-<os>-<arch>.zip` (and `-setup.exe` on Windows) into `release-dist`, and formcompiler renames them to its own platform names. The experimental Android extra runs `setup/build_android "$FORMCOMPILER_VERSION"` ([[Android]]); its failure does not block the release.
7. **Publish.** formcompiler drafts the release `formrec-vX.Y.Z` on its release page; the owner reviews and publishes it.

macOS: with formcompiler's Developer ID (`APPLE_SIGNING_IDENTITY`) the build turns on the hardened runtime, signs `formrec-desktop` and the `formrec-node` sidecar with `src-tauri/entitlements.plist`, notarizes when `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` are set, and retries stapling. Windows: formcompiler signs the executables and the installer. Without the identity the app is signed ad hoc.

## Version sites

The v0.15.1 release commit (`git show --stat e06bb0b`) changed these:

| File | What changes |
| --- | --- |
| `package.json`, `package-lock.json` | `version` (the lock twice) |
| `src-tauri/tauri.conf.json` | `version` (formcompiler and the Android build read it here) |
| `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` | the shell crate |
| `extension/manifest.json` | the extension's version |
| `README.md` | the version badge and the `Status: Live - vX.Y.Z` badge |
| `src/HASHOUT_LOG.md`, `web/HASHOUT_LOG.md` | the current build lines |
| `CHANGELOG.md` | the release's section |

## The CHANGELOG

Newest first. Each section is headed `## vX.Y.Z · YYYY-MM-DD` with one opening sentence, then New, Improved, Changed, Fixed and Known issues written for the person using the app. A release that only carries a failed build's fix says so in its first line (v0.15.1 carries v0.15.0; v0.14.2 carries v0.14.1).

## Related

[[Development-Workflow]] · [[Desktop-Shell]] · [[Android]]
