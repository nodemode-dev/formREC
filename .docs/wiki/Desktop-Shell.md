# Desktop Shell

The desktop app is a Tauri 2 shell in `src-tauri/` around `formrec serve --desktop`, run by a bundled Node 22 (the `formrec-node` sidecar) from the app's resources. The server prints one JSON line with the window's loopback address and token; the window opens that address and nothing else, and shows only when the page says it is ready. The shell adds what a web page cannot do: floating windows over every app, the tray, system-wide shortcuts, system-wide clicks, the macOS menu bar, the titlebar, file and link opening, and an iPhone over USB as a source.

## Layout

| Path | What lives there |
| --- | --- |
| `src-tauri/src/main.rs` | start-up: the sidecar, the window, plugins (global shortcut, deep link, single instance), Help, Install the Recorder Browser |
| `src-tauri/src/packaged.rs` | finding the sidecar and the app's files in a packaged app |
| `src-tauri/src/reveal.rs` | the window stays hidden until the page calls `app_ready` |
| `src-tauri/src/menu.rs` | the native menu (hash routes), built from the window's `MENUS` |
| `src-tauri/src/titlebar.rs`, `src-tauri/src/traffic_lights.rs` | the frame chosen when the window is built; the macOS buttons in the page's title row |
| `src-tauri/src/desktop.rs` | floating bubble, controls and drawing windows, the tray (Quick Record, Pause, Stop and Save, Restart, Cancel, Open FormREC, Quit FormREC), system-wide shortcuts, notifications, display listing |
| `src-tauri/src/clicks.rs` | system-wide clicks while a take records (macOS and Windows; not Linux) |
| `src-tauri/src/system.rs` | hiding desktop icons and Do not disturb |
| `src-tauri/src/media.rs` | Linux: turns on the WebKitGTK media stream and allows the microphone and camera for the app's own page only |
| `src-tauri/src/phone.rs` | macOS: an iPhone or iPad over USB as a studio source |
| `src-tauri/src/links.rs` | formrec:// links and opened files, queued until the page is ready |
| `src-tauri/src/ui_scale.rs`, `src-tauri/src/desktop_entry.rs`, `src-tauri/src/system_wayland.rs` | the family's modules: interface size, the AppImage's menu entry, the system's Wayland libraries |
| `src-tauri/tauri.conf.json` | `FormREC`, `ai.nodemode.formrec`, the `formrec-node` external binary, `.frec` file association, the `formrec` scheme; the version formcompiler reads |
| `src-tauri/windows/` | the NSIS hooks: the installer stops the engine first |
| `setup/stage_desktop` | stages the build, the production dependencies and the pinned Node runtime (`setup/node-runtime.sha256`) |
| `setup/build_release` | what formcompiler runs per target: signing, notarization, the stapling retry, the release zips |
| `web/desktop-bubble.html`, `web/desktop-controls.html`, `web/desktop-overlay.html` | the floating windows' pages |
| `web/src/features/desktop.ts`, `src/features/desktop/` | Preferences, Desktop app, and the server's side (schema, defaults, the X11 native display feed) |

## How it works

At start the shell runs the sidecar with the server's built files. The server listens on 127.0.0.1:8772 and prints its ready line; the shell opens the window on that address. Other addresses open in the person's browser. Floating windows load their pages from the same origin with the same token. The macOS menu bar is built from the page's `MENUS` list without its Edit and Window menus; on Linux and Windows the window has no system frame and the page draws FormREC's titlebar, unless the person chose the desktop's titlebar on Linux, which the shell reads before building the window.

Global shortcuts are registered from the settings the page sends; one another app already holds is reported back as not bound. A shortcut, a tray row or a floating control runs a studio command in the page (`DESKTOP_COMMANDS` in `web/src/studio-logic.ts`), except draw and confetti, which the overlay handles.

## The contract

1. The window opens the server's loopback address and nothing else.
2. A studio action from the shell goes through the page's command, never a second implementation.
3. The family's modules are copied unchanged.
4. Artifact names (`formrec-<version>-<os>-<arch>.zip`), `formrec-node` and `formrec-desktop` stay as they are: formcompiler's globs and the registry read them.

## Gotchas

- Tauri does not sign resources; `setup/build_release` signs any Mach-O file among the bundled packages itself (today the node-pty addon and its spawn helper).
- Apple's ticket service lags: stapling is retried every 30 seconds, up to 10 times.
- Windows: the build opens Node's zip with Windows' own `tar.exe` when `unzip` is missing (v0.14.2).
- Linux: a bundle leaves out the key store's musl-only native package, which stopped linuxdeploy (v0.15.1).
- Linux: system-wide click highlights are not available; X11 would need libX11 and Wayland gives no app the global pointer.

## Related

[[Architecture]] · [[Manual-Desktop-App]] · [[Releasing]]
