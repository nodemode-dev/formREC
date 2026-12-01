# setup HASHOUT log

The release scripts' decisions and why, newest last. Read before changing `build_release` or `stage_desktop`.

## v0.10.0 | the bundle is FormREC.app {#form-rec-name}

- refers-to: build_release, stage_desktop, ../build_app, ../build_app.bat
- logged: v0.10.0 | 2026-12-01 13:30 EST

`build_release` reads `PRODUCT` from `tauri.conf.json` `productName`, so the paths it builds (`$RELEASE/bundle/macos/$PRODUCT.app`, `$PRODUCT.AppImage`, the Windows stage folder) follow the new name with no script change. Only text a person reads moved to FormREC.

Removed lines, quoted:

- build_release: `# Builds FormRec's desktop release`, `release-dist/*.zip of FormRec.app)`, `echo "the signed formrec-node runs FormRec $ran"`
- stage_desktop: `# Lays out what the FormRec desktop app`, `echo "FormRec $pkg_version"`, `FormRec ships Node 22"`
- build_app: the usage line `Builds FormRec start to finish`, `FormRec.app in a zip`, `say "FormRec v$version"`, `die "FormRec's desktop app builds`
- build_app.bat: `echo [build_app] FormRec v%APPV%`, `echo Builds the FormRec desktop app`

Not changed: the artifact names `formrec-<version>-<os>-<arch>.zip` (formcompiler's globs and the registry read them), `formrec-node`, `formrec-desktop`.

Left for the owners of the Rust shell: `linux_desktop_run.mjs` finds the main window with `xdotool search --name '^FormRec$'` and expects the tray labels `Open FormRec` and `Quit FormRec`. Those strings come from `src-tauri/src/main.rs` and `menu.rs`; the script changes in the same step as they do.
