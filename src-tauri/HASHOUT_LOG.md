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

Not changed here, because they are Rust and server code that other owners hold: `src/packaged.rs` and `src/main.rs` still name `FormRec` (the Linux `lib/FormRec/app` candidate follows Tauri's `productName` directory, `/Applications/FormRec.app`, `%LOCALAPPDATA%\FormRec`, the main window title). They must follow `productName` or the packaged app will not find its files.

## v0.10.0 | the macOS menu from the window's list {#menu-from-window}

- refers-to: src/menu.rs `build` `menu_set` `menu_state` `handle` `assemble`, src/main.rs (`.manage(menu::Rows::default())`, the two commands), build.rs `APP_COMMANDS`, capabilities/main.json; ../web/src/native-menu.ts, ../web/src/menus.ts `MENUS`
- logged: v0.10.0 | 2026-12-01 13:50 EST (rec-menus)
- removed: the hand-kept File, View and Help submenus (`.item(&route(app, "#/record", "New Recording", Some("CmdOrCtrl+N"))?)`, `.item(&MenuItemBuilder::with_id("app:browser", "Install the Recorder Browser...").build(app)?)`, `MenuItemBuilder::with_id("app:reload", "Reload")`), the `route:` ids and `handle`'s `window.location.hash = ...` eval.

The window's in-window bar and the system menu were two lists that had drifted (the window had Open, Open Recent, Export as FormREC Package, the theme and the agents rows; the system menu had none of them). The system menu is now built from the window's list: `native-menu.ts` sends it with `menu_set` (a sync command, so it runs on the main thread, where AppKit wants menus built), and the shell makes the window's first menu the application menu (its rows, then Services, Hide, Hide Others, Show All, Quit), puts the standard Edit after File and Window (now with Enter Full Screen and Close Window, which were in the old View and File) before Help, and ends Help with the disabled version row. Item ids are `cmd:<id>`; a chosen item goes back to the window as `window.dispatchEvent(new CustomEvent('formrec:menu', { detail: "<id>" }))`, except `help.browser`, which the shell runs itself (`install_browser`) as before. `menu_state` sets enabled and tick states the window sends after they change. An accelerator Tauri cannot read is left off its item instead of failing the menu.

`menu_set` does nothing on Linux and Windows, and `setup` still sets a menu only on macOS: they keep the in-window bar and get no native bar. Until the window sends its list, and when the person keeps the menus in the window, the bar is `build`'s application, Edit and Window menus.
