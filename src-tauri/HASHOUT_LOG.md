# src-tauri HASHOUT log

The desktop shell's packaging decisions and why, newest last. Read before changing `tauri.conf.json`.

## v0.10.0 | the app is named FormREC {#form-rec-name}

- refers-to: tauri.conf.json `productName`, the splash window `title`, `longDescription`, `fileAssociations`; splash/index.html; Cargo.toml `description`
- logged: v0.10.0 | 2026-12-01 13:30 EST

The owner named the app and its bundle FormREC. Tauri builds the macOS bundle, the AppImage's file name and the Windows installer's product name from `productName`, so it changes here and nowhere else in the config.

Kept as they were, because they are identifiers and not names a person reads: `identifier` `ai.nodemode.formrec`, `mainBinaryName` `formrec-desktop`, the sidecar `formrec-node`, the `formrec` URL scheme, the `application/x-formrec` type and the lowercase artifact names `formrec-<version>-<os>-<arch>.zip`.

Removed lines, quoted:

- `"productName": "FormRec",`
- `"title": "FormRec",` (the splash window)
- `"longDescription": "FormRec records each source ...`
- `"name": "FormRec Recording",` and `"description": "A FormRec recording package",`
- `"description": "A video FormRec can import",`
- splash/index.html: `<title>FormRec</title>`, `alt="FormRec"`, `Starting FormRec` (text and aria-label); the splash is a fixed 360 by 200 window with the same one-line paragraph, so the longer word changes no layout.
- Cargo.toml: `description = "FormRec desktop app: ...`

The Rust shell followed in the next commit; the rule for each string is in the entry below.

## v0.10.0 | the shell's strings follow the name by three rules {#form-rec-shell}

- refers-to: src/main.rs, src/packaged.rs, src/desktop.rs, src/system.rs, src/phone.rs, Info.plist; ../setup/linux_desktop_run.mjs; ../src/agents/clients.ts, index.ts
- logged: v0.10.0 | 2026-12-01 14:50 EST

(a) Where the installer puts the app follows the bundle name: `lib/FormREC/app` in `app_folder` (Tauri's Linux folder is `usr/lib/<productName>`, seen in the built AppImage), `/Applications/FormREC.app`, `/opt/FormREC`, `%LOCALAPPDATA%\Programs\FormREC` and `\FormREC` and `Program Files\FormREC` in `desktopCandidates` (macOS and Windows paths are case-insensitive, so an install made under the old spelling still resolves).

(b) A person's existing state does not move. The app's data folder is `~/formrec` and Tauri's app data directory is named from the identifier `ai.nodemode.formrec`, both unchanged. `command_folder` keeps `%LOCALAPPDATA%\FormRec\bin` for the `formrec.cmd` launcher: a person who put that folder on PATH under 0.9.0 would otherwise be told it is not on PATH, because the PATH comparison is case-sensitive. The macOS shortcuts `FormRec Focus On` and `FormRec Focus Off` are names a person typed into Shortcuts, matched exactly against `shortcuts list`, and `tests/desktop-native-plans.test.ts` pins them; the guidance sentence that tells a person to make them still names them so. `Add-Type -Namespace FormRec` and the Objective-C class `FormRecPhoneRecordingDelegate` are identifiers, not text.

(c) Text a person reads says FormREC: both window titles, the dialog titles and messages, the tray labels, tooltip and menu items, the notification inhibitor's application name, the guidance sentences, the camera, microphone and local network prompts in `Info.plist`, the `formrec` launcher script's header line, and the agents kit's usage text. `linux_desktop_run.mjs` looks for `^FormREC$` and the tray labels `Open FormREC` and `Quit FormREC` in the same commit.

Removed lines, quoted: `.title("FormRec")` (main.rs twice, desktop.rs once), `"Open FormRec"`, `"Quit FormRec"`, `"FormRec: recording"`, `"FormRec: paused"`, `.tooltip("FormRec")`, `candidates.push(prefix.join("lib/FormRec/app"));`, `/Applications/FormRec.app/Contents/MacOS/formrec-desktop`, `'/opt/FormRec/formrec-desktop'`, `path.join(local, 'Programs', 'FormRec', 'formrec-desktop.exe')`.

## v0.10.0 | the macOS menu from the window's list {#menu-from-window}

- refers-to: src/menu.rs `build` `menu_set` `menu_state` `handle` `assemble`, src/main.rs (`.manage(menu::Rows::default())`, the two commands), build.rs `APP_COMMANDS`, capabilities/main.json; ../web/src/native-menu.ts, ../web/src/menus.ts `MENUS`
- logged: v0.10.0 | 2026-12-01 13:50 EST (rec-menus)
- removed: the hand-kept File, View and Help submenus (`.item(&route(app, "#/record", "New Recording", Some("CmdOrCtrl+N"))?)`, `.item(&MenuItemBuilder::with_id("app:browser", "Install the Recorder Browser...").build(app)?)`, `MenuItemBuilder::with_id("app:reload", "Reload")`), the `route:` ids and `handle`'s `window.location.hash = ...` eval.

The window's in-window bar and the system menu were two lists that had drifted (the window had Open, Open Recent, Export as FormREC Package, the theme and the agents rows; the system menu had none of them). The system menu is now built from the window's list: `native-menu.ts` sends it with `menu_set` (a sync command, so it runs on the main thread, where AppKit wants menus built), and the shell makes the window's first menu the application menu (its rows, then Services, Hide, Hide Others, Show All, Quit), puts the standard Edit after File and Window (now with Enter Full Screen and Close Window, which were in the old View and File) before Help, and ends Help with the disabled version row. Item ids are `cmd:<id>`; a chosen item goes back to the window as `window.dispatchEvent(new CustomEvent('formrec:menu', { detail: "<id>" }))`, except `help.browser`, which the shell runs itself (`install_browser`) as before. `menu_state` sets enabled and tick states the window sends after they change. An accelerator Tauri cannot read is left off its item instead of failing the menu.

`menu_set` does nothing on Linux and Windows, and `setup` still sets a menu only on macOS: they keep the in-window bar and get no native bar. Until the window sends its list, and when the person keeps the menus in the window, the bar is `build`'s application, Edit and Window menus.

## v0.11.0 · the traffic lights sit in the page's title row {#traffic-lights}

- refers-to: src/traffic_lights.rs (new), src/main.rs `open_main` (`title_bar_style`, `hidden_title`, `on_page_load`) and `main` (`on_window_event`), capabilities/main.json; ../web/src/prepaint.ts, ../web/styles/menu.css
- logged: v0.11.0 · 2026-12-01 20:00 EST (dock-menus)

Standard line 5: on macOS the top-left content starts right of the traffic lights (78 px), set before the first paint and removed in full screen. In 0.10.0 the main window had the system's title bar ("FormREC" beside the lights) above the page's own 40 px title row. The window is now `TitleBarStyle::Overlay` with `hidden_title(true)` on macOS only, as FormVis does. The page's row is the title bar.

`traffic_lights.rs` ports FormVis's `traffic_lights.rs` with the row at 40 px (web/app.css `--titlebar-h`) in place of FormVis's 38. Tao's `traffic_light_position` is not used, for FormVis's reason: it sizes the container to the button height plus y and moves the buttons sideways only. Here the container is the whole row, and each button's origin is set on both axes, 14 px from the left. This runs after the window is built, on page load, and on resize, focus, theme and scale changes, and again 120 ms later, because AppKit lays the title bar out again at those moments. `follow` also tells the page whether the window is in full screen (`html.is-fullscreen`), which drops the page's 78 px inset. The page sets `html.has-overlay-titlebar` itself in prepaint before the first paint, so the inset is never applied late. Removed from main.rs: `let window = WebviewWindowBuilder::new(handle, "main", WebviewUrl::External(url))`, which became the `builder` with the macOS title bar options.

`standardWindowButton` needs objc2-app-kit's `NSButton` and `NSControl` features. Cargo.toml (the lead's file) lists only `NSWindow`, `NSView`, `NSResponder`, `objc2-core-foundation` and `NSColor`. tao enables both features on the same crate, and Cargo unifies features, so the shell builds today. Adding the two names to Cargo.toml is asked of the lead in rec011-requests.md. `capabilities/main.json` adds `core:window:allow-start-dragging` and `core:window:allow-internal-toggle-maximize` for Tauri's drag-region script, because the page's title row now moves the window.

## v0.13.0 · the Windows installer stops the engine first {#nsis-engine-stop}

- refers-to: windows/hooks.nsh (new), tauri.conf.json `bundle.windows.nsis.installerHooks`
- logged: v0.13.0 · 2026-12-11 (form suite)

The desktop app runs the server in its own process, the bundled Node runtime `formrec-node.exe` (the `externalBin` sidecar), which keeps running while the window closes and can hold files under the install folder. An update or uninstall then stopped with a file-in-use error. Tauri's NSIS installer only checks the main program, so `hooks.nsh` (after formpdf's) runs `"$SYSDIR\taskkill.exe" /F /T /IM formrec-node.exe` in NSIS_HOOK_PREINSTALL and NSIS_HOOK_PREUNINSTALL (`/T` takes the server's own children, such as FFmpeg and the recorder's browser, with it), drops the result with `Pop $0` (no engine running is not an error) and waits 800 ms for Windows to release the files. `installerHooks` is merged into the existing `nsis` object beside `installMode`.

## v0.14.0 · the Linux AppImage uses the system's Wayland libraries {#system-wayland}

- refers-to: src/system_wayland.rs (new), src/main.rs `main`
- logged: v0.14.0 · 2026-12-11 (form suite follow-up)

The Linux release zip holds `FormREC.AppImage`, which carries libwayland-client, -cursor, -egl and -server from the build machine. A newer system's Mesa EGL driver needs its own newer libwayland-client, and with the bundled copy found first WebKitGTK stops at start with "Could not create default EGL display: EGL_BAD_PARAMETER". `system_wayland.rs` is FormVis 2.10.1's file, the one every other Form app with an AppImage carries, with the opt-out named `FORMREC_BUNDLED_WAYLAND` and its message starting `formrec:`. On Linux, `main` calls `use_system_wayland` right after `packaged::command_line`, so a command-line run that opens no window is left alone. When `APPDIR` is set and the AppImage carries those libraries, the program starts itself again once with the system's copies in `LD_PRELOAD`. The `formrec-node` server is started by the window, so it inherits the same `LD_PRELOAD`. `FORMREC_BUNDLED_WAYLAND=1` keeps the AppImage's copies. Without `APPDIR`, as in a development run, nothing changes. The 0.13.0 sprint left this out because it read FormREC as having no AppImage. Not run on a Wayland desktop here.

## v0.14.0 · the AppImage adds itself to the applications menu {#desktop-entry}

- refers-to: src/desktop_entry.rs (new), src/main.rs `DESKTOP_ENTRY`, `desktop_entry_status`, `desktop_entry_set`, the builder and `setup`; build.rs `APP_COMMANDS`; capabilities/main.json
- logged: v0.14.0 · 2026-12-11 (form suite follow-up)

`desktop_entry.rs` is the family's file, unchanged apart from rustfmt for this repository's line width. On Linux, when the app runs from an AppImage (`APPIMAGE` set), `setup` calls `desktop_entry::sync` before `deep_links`. It writes `~/.local/share/applications/ai.nodemode.formrec.desktop`, with the AppImage path in `Exec` and `TryExec`, the hicolor icons copied from the AppImage, `Categories=AudioVideo;Video;Recorder;` (from `bundle.category` Video) and `StartupWMClass` set to the program's name. A moved AppImage gets its entry rewritten at the next start. The file `desktop-entry-off` in the config folder turns it off; `desktop_entry_set` writes or removes that file and the entry. This entry is a separate file from the deep-link plugin's `formrec-desktop-handler.desktop`, which is `NoDisplay=true` and only routes `formrec://` links, so the two do not clash. The deb installs its own entry, and with no `APPIMAGE` set nothing here runs. On macOS and Windows the two commands answer "none". Not run on a Linux desktop here.

## v0.15.0 · the titlebar is chosen when the window is built {#titlebar}

- refers-to: src/titlebar.rs (new), src/main.rs `open_main` (`decorations`, the second `initialization_script`), src/menu.rs (header); build.rs `APP_COMMANDS`; capabilities/main.json
- logged: v0.15.0 · 2026-12-15 18:20 EST

CONTRACTS.md C4 and discussion #43. Linux and Windows: the main window is built with `decorations(false)`, and the page draws the one row (mark, menus, centred title, minimise, maximise or restore, close). Dragging, double-click to maximise and the resize edges go through Tauri's window commands, so `main.json` gains `start-resize-dragging`, `minimize`, `toggle-maximize`, `is-maximized` and `close`. Linux only: "Use the desktop's titlebar" is `titlebar.json` in the app config folder, read in `open_main` before `build()`, so the first frame already has the chosen frame; a change also calls `set_decorations` on the open window and the page moves its row. The page learns the choice from an initialization script (`__FORMREC_TITLEBAR__`, read only) that runs before `prepaint.js`, so it never paints the wrong titlebar first. macOS: the Overlay titlebar with the traffic lights, and the menus only in the system menu bar; the old "Menus in Window" choice (`formrec.menusInWindow`) is gone, because no menu bar may be drawn in a window on macOS. `cargo check --locked` on Linux x86_64 (WebKitGTK 4.1 development packages, empty stand-ins for the ignored sidecar and `app/` that `tauri-build` requires) passes with no warnings.

## v0.16.1 · closing and quitting ask while a recording is not saved {#close-guard}

- refers-to: src/close_guard.rs (new), src/main.rs (`on_window_event`, `invoke_handler`), src/menu.rs `quit_item` `handle`, src/desktop.rs `tray_event` `close_windows`; build.rs `APP_COMMANDS`; capabilities/main.json; ../web/src/features/desktop.ts `guardClose`
- logged: v0.16.1 · 2026-12-23
- removed: `sub.append(&PredefinedMenuItem::quit(app, None)?)?;` and `.quit()` (menu.rs), `app.exit(0);` in `tray:quit` (desktop.rs)

The window's close button, Alt F4 and the window manager do not run the page's `beforeunload`, so a take could end unasked. The guard is FormWav's: the page arms it, a close is held, the page asks and answers. A page that never armed it closes at once, and a second request more than 8 seconds after an unanswered one closes too. The page is told with `eval`, as the shell's other calls are, so no event permission is added.

Quit in the tray and in the macOS application menu ends the app without a close request, so both go through `close_guard::quit`; macOS's own Quit item cannot be held, hence an item of ours with the same name and Cmd+Q. Quit from the Dock's menu still ends the app at once. "ask" brings the window forward, because Quit in the tray can come while the window is minimised. "close" also closes the floating windows: Tauri keeps the app running while any window is open, and the bubble and the controls are open during a take. `cargo check --locked` on Linux passes; not run in a real window.

## v0.16.1 · the browser's menu is off inside the team player's frame {#browser-menu-frames}

- refers-to: src/browser_menu.rs (new) `FRAMES`, src/main.rs `open_main` (the third initialization script); ../web/src/teamsync.ts `teamPlayer`, ../web/src/browser-menu.ts
- logged: v0.16.1 · 2026-12-23

The team player shows a recording from the relay in a frame. The relay is another origin, so `hideBrowserMenu` in the page cannot reach it. Tauri runs `initialization_script_for_all_frames` in every frame of the window; `browser_menu.rs` is the family's file with the rule of `browser-menu.ts` (the menu stays where text is typed), and it does nothing in the window's own page. The frame's sandbox, the content security policy and the relay's page are unchanged, so the same page in a person's browser keeps its menu. The floating windows show no frame and do not carry the script.
