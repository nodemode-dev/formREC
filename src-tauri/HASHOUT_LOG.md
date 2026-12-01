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
