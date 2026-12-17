# Getting Started

How to get FormREC: the released desktop app, the Android APK, or a checkout you run and build yourself.

## The desktop app

Download from formai.tools (https://formai.tools/get/formrec/macos, and the same address ending in windows or linux), or from the FormREC releases on formcompiler's release page (https://github.com/nodemode-dev/formcompiler/releases?q=formrec-v). Every build is compiled, signed and released by formcompiler; this repository holds the source. The file to pick for each computer is on [[Manual-Desktop-App]]. It needs macOS 14 or newer, Windows 10 or newer, or Linux with glibc 2.35 or newer.

## The Android APK

`formrec-<version>-android-arm64.apk` is attached to the same formcompiler release from v0.15.0 (the index lists `formrec-0.15.1-android-arm64.apk`). It needs **Android 14 or later on 64-bit ARM** (arm64-v8a). It is in testing and unchecked on a physical device; see [[Android]].

## Run from source

**Requires:** Node.js 22 or newer. FFmpeg is optional (MP4 export, seek indexes, GIFs, share renditions). The desktop shell also needs Rust and the Tauri 2 system packages.

### macOS and Linux

```sh
git clone git@github.com:nodemode-dev/formREC.git
cd formREC
./formrec_oc_install   # the packages, the recorder's Chromium, and a build of the server and the client
./formrec              # the server on 127.0.0.1:8770, the client recompiling as you edit, the page opened
```

### Windows

The same with the batch twins: `formrec_oc_install.bat`, then `formrec.bat`.

### Without the launchers

```sh
npm ci && npx playwright install chromium && npm run build
node dist/src/cli.js serve --codebase /path/to/repo --repo-url https://github.com/org/repo --open
```

The page opens at http://127.0.0.1:8770/?token=... with the run's token.

## The launchers

Like the rest of the Form family, the launchers come in three places, each shell script with a .bat twin: `formrec`, `formrec_oc_install` and `build_app` at the root; `web/boot_frontend` and `web/oc_install` for the client; `tools/boot_backend` and `tools/oc_install` for the server.

| Command | Does |
| --- | --- |
| `./formrec` (or `boot`) | both halves, the page opened |
| `./formrec install` | the same as `./formrec_oc_install` |
| `./formrec backend [args]` | the server only (`tools/boot_backend`; args go to `formrec serve`) |
| `./formrec frontend` | the client only, recompiling `web/` into the build as you edit |
| `./formrec build` | the same as `./build_app` |
| `./formrec desktop dev` | the desktop window from source (stages the app with `setup/stage_desktop`, then `cargo run`) |
| `./formrec serve`, `mcp`, `agents`, `relay` | the built server, the MCP server on stdio, the agent kit, a relay |
| `./formrec record`, `validate`, `check`, `rerecord`, `login`, `list`, `url`, `version` | the command line's own commands |
| `./formrec test [files]` | the whole test suite, or named files |
| `./formrec lint` | type-check and check the agents' tool references |
| `./formrec clean [--all]` | remove the build (and `node_modules` with `--all`) |

## npm scripts

| Script | Does |
| --- | --- |
| `npm run build` | the server (`tsc`), the client (`tsc` for `web/`) and the copied web files |
| `npm run check` | type-check the server and the client |
| `npm test` | build, then the full vitest suite (unit, server, MCP and real headless recordings, about an hour) |
| `npm run test:critical` | the critical-path suite PRs run (the files in `vitest.critical.config.ts`, about four minutes on two cores) |
| `npm run coverage` | the full suite with coverage |
| `npm run mcp` | the MCP server on stdio |
| `npm run agents`, `agents:sync`, `agents:check` | the agent kit |
| `npm run notices`, `notices:check` | `THIRD-PARTY-NOTICES.txt` |

## Build the desktop app yourself

```sh
./build_app            # --server-only, --skip-web, --target TRIPLE, --yes
```

It checks Node and npm, installs packages if missing, builds into the dist folder, checks Rust (with the target) and WebKitGTK on Linux, stages the app with `setup/stage_desktop`, and bundles it with `setup/build_release` into the release-dist folder. Targets: `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-pc-windows-msvc`, `x86_64-unknown-linux-gnu`. With `APPLE_SIGNING_IDENTITY` set it signs with the hardened runtime and notarizes; without it the app is signed ad hoc.

## Ports and folders

| What | Where |
| --- | --- |
| The command line's app | 127.0.0.1:8770 (`FORMREC_PORT`) |
| Guests | 8771, HTTPS on every interface, only while guests are on |
| The desktop app | 127.0.0.1:8772 |
| Share links on this network, the recorder SDK | 8773 and 8774, while turned on |
| `formrec mcp --http` | 127.0.0.1:8775 |
| The tunnel's share server | 127.0.0.1:8776 |
| The relay | 8780 on the server you deploy it to |
| Data | `~/formrec` (`FORMREC_DATA`) |

## Related

[[Architecture]] · [[Development-Workflow]] · [[Troubleshooting]]
