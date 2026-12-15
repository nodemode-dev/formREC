---
name: desktop-shell
description: Changes to FormREC's Tauri 2 desktop shell in src-tauri and its release scripts in setup. Use for the window, the splash and reveal, the native menu, the formrec-node sidecar, serve --desktop, the app icons, staging, bundling, signing, notarization and stapling, the FormCompiler entry, or the desktop app not finding its server.
---

# desktop-shell

Read `src/HASHOUT_LOG.md` (#desktop) before changing anything here.

## How it fits together

- **One server.** `src-tauri/src/main.rs` starts the sidecar `formrec-node` (a bundled Node 22) on `app/dist/src/cli.js serve --desktop`. That mode (`src/cli.ts`) prints one JSON line `{"formrec":"desktop","version","url","port","data","recorderBrowser"}`, never opens a browser, prefers port 8772 (so the page keeps its storage between launches) and falls back to any free loopback port, and exits when its stdin closes or on SIGTERM. The shell kills it after 8 s if it is still running at quit. The CLI, MCP and the window are one code path: test the server with `npm test`, not through the window.
- **Loopback only.** The window loads only the 127.0.0.1 URL on the port the server named; anything else opens in the person's browser and downloads go to Downloads. The guest listener still binds the network on its own port while guests are on.
- **No flash.** `reveal.rs`: the splash (`src-tauri/splash`, the official mark) shows while the server starts; the main window stays hidden until a start-up script the shell injects calls `app_ready`, the only command the remote page may call (`capabilities/`). The window's ground is the page's `--bg-primary` for the system theme, because on Windows and Linux it is visible before the page paints. A theme chosen in Settings applies from the page's first paint (`web/src/prepaint.ts`).
- **Menu.** `menu.rs`: on macOS, FormREC, File, Edit, View, Window and Help; File and Help mirror the window's menus and set hash routes (`#/`, `#/library`, `#/record?mode=screen|camera|audio`, `#/demo/self-tour`, `#/demo/studio-guest`). Help > Install the Recorder Browser asks, then downloads Playwright's Chromium (only headless walkthroughs need it). A new demo needs a menu item here as well as the four lists `tests/demos.test.ts` checks.
- **Titlebar (0.15.0).** `titlebar.rs`: Linux and Windows build the main window with `decorations(false)` and the page draws its own titlebar (`web/src/titlebar.ts`: the mark and menus, the centred title, minimise, maximise or restore, close, drag on empty space, double-click to maximise, resize edges). Linux only: `titlebar.json` in the app's config folder holds "Use the desktop's titlebar", read when the window is built (`titlebar_get`, `titlebar_set`), with the menus as a row under the desktop's frame. macOS: the system menu bar only, never a menu bar in the window; the shell tells the page before its first script (`window.__FORMREC_TITLEBAR__`), and `web/src/prepaint.ts` sets the classes before the first paint.
- **Single instance.** A second launch focuses the existing window.
- **Bundle.** Identifier `ai.nodemode.formrec`, macOS 14.0, the camera, microphone and local-network texts in `Info.plist`, `entitlements.plist` with `allow-jit` (V8 under the hardened runtime). Icons from the official dark tile (`npx --yes @tauri-apps/cli@2 icon`), only the six files the bundle uses.

## Building and releasing

- `setup/stage_desktop --target [triple]` checks that `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` agree, builds FormREC, and stages `src-tauri/app/` (dist, licences, production dependencies without install scripts or browsers) and the Node runtime for the target, checked against `setup/node-runtime.sha256` (`FORMREC_NODE=[binary]` uses a local one). It smoke-tests the staged app.
- `setup/build_release --target [triple]` is what FormCompiler runs (`apps/formrec.json` in nodemode-dev/formcompiler, version source `src-tauri/tauri.conf.json`). Triples: aarch64-apple-darwin, x86_64-apple-darwin, x86_64-pc-windows-msvc, x86_64-unknown-linux-gnu; it passes `$FORMCOMPILER_CONFIG_ARG` to `tauri build`. Outputs in `release-dist/`: `formrec-[v]-{macos-arm64,macos-x86_64,windows-x86_64,linux-x86_64}.zip` and the Windows `-setup.exe`.
- macOS: every Mach-O in the resources is signed; with `APPLE_SIGNING_IDENTITY` the hardened runtime is on, Tauri signs the app and the sidecar and notarizes; the script staples every 30 s up to 10 times until `stapler validate` passes, then checks the unzipped app (deep strict verify, Developer ID, team, runtime, `allow-jit` on `formrec-node`, staple, spctl, and that the signed `formrec-node` runs the app). Without an identity everything is ad hoc and the check requires `Signature=adhoc`.
- Changing the output names, the triples or the version source means changing `apps/formrec.json` in FormCompiler too.

## Checks

On Linux: `cargo fmt --check`, `cargo check --locked`, `cargo clippy` and `cargo test` in `src-tauri` with `CARGO_TARGET_DIR` outside the repo (delete it after; the disk is shared), and `bash -n setup/*`. CI's `desktop` job in `ci.yml` does the same with stand-in sidecar and resources. The window itself, macOS signing and the Windows installer are only exercised by a FormCompiler release.

## For agents

An MCP client still runs `formrec mcp` (or the checkout's `node dist/src/cli.js mcp`); the desktop app and the MCP server read the same data folder (`~/formrec` or `FORMREC_DATA`), so recordings an agent makes appear in the window. Every running `formrec serve`, the app's (`--desktop`, port 8772 when free) or the command line's, publishes where it is in `[data]/servers/[pid].json` (port, pid, desktop, version, started; atomic, 0600, removed on a clean stop) through `src/store/server-file.ts`. Player links from `formrec_record`, `formrec_get` and `formrec_demos`, and `formrec url`, come from `playerBase()` in `src/cli.ts`, asked again on every MCP call: it takes a live published server, the desktop app's first, else `FORMREC_PORT` (8770 by default), always on 127.0.0.1 with the data folder's token. A published file counts only when its process is alive and the port answers `GET /api/info` with this data folder's token and folder within a short timeout, so a file left by a crash (or a port another program took since) is ignored, and a dead process's file is removed.
