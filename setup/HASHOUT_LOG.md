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

`linux_desktop_run.mjs` finds the floating windows with `xdotool search --name '^FormRec$'` and expects the tray labels `Open FormRec` and `Quit FormRec`; they changed to `^FormREC$`, `Open FormREC` and `Quit FormREC` in the same commit as the Rust titles and labels (see ../src-tauri/HASHOUT_LOG.md).

## v0.10.0 | the terminal addon ships and is checked at staging {#node-pty}

- refers-to: stage_desktop `find ... -delete`, the sidecar check; build_release's macOS signing loop
- logged: v0.10.0 | 2026-12-01 14:35 EST

The agent dock's terminals load `@lydell/node-pty`, whose prebuilt addon for each platform is an optional package (`@lydell/node-pty-<os>-<cpu>`) that `npm ci --omit=dev --ignore-scripts` installs by `os` and `cpu` on each target's own runner, so no script step chooses it. What ships: `prebuilds/linux-x64/pty.node`; `prebuilds/darwin-<cpu>/pty.node` and `spawn-helper` (mode 755); `prebuilds/win32-x64/` with `conpty.node`, `conpty_console_list.node`, `conpty/conpty.dll` and `conpty/OpenConsole.exe`.

macOS: the signing loop in `build_release` signs every Mach-O file under `src-tauri/app`, found with `file`, so `pty.node` (a bundle, signed without the sidecar's entitlements) and `spawn-helper` (an executable, signed with them) are covered with no change, under the same Developer ID as the sidecar, which is what library validation needs. Windows: formcompiler signs what is left unsigned in the zip; `conpty.dll`, `OpenConsole.exe` and the `.node` files sit in `app/node_modules` and go into the NSIS installer and the portable zip as resources.

Added: `*.pdb` joins the files deleted from the staged app (about 10 MB of Windows debug symbols that only a debugger reads), and the sidecar now loads `@lydell/node-pty` from the staged app and stops the build if it cannot, because the dock reports "Terminals need a later version of FormREC" at run time instead.

Removed lines, quoted:

- `# What only a compiler or a debugger reads: source maps and type declarations.`
- `find "$APP" -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete`

## v0.14.2 | the Windows Node zip opens without unzip {#node-zip}

- refers-to: stage_desktop, the `zip)` branch of the Node runtime step
- logged: v0.14.2 · 2026-12-12

FormREC 0.14.1's `windows-x64` build stopped in `stage_desktop` with "unzip: command not found" (exit 127), right after the pinned `node-v22.23.4-win-x64.zip` matched its SHA-256. The script had not changed since 0.10.0, and earlier Windows builds opened the zip with `unzip`, so the Git Bash on the Windows runner no longer has it. Git Bash's own `tar` is GNU tar, which cannot read a zip. The `zip)` branch still uses `unzip` when it is there. Otherwise it uses Windows' own `tar.exe` (bsdtar, in `%SYSTEMROOT%\System32` since Windows 10 1803), found through `cygpath -u "$SYSTEMROOT"`, with the same two members, `node.exe` and `LICENSE`. bsdtar 3.7 on Linux took exactly those two files out of `node-v22.23.4-win-x64.zip`. Not run on a Windows runner here.

Changed line, quoted:

- `    zip) (cd "$work" && unzip -q "$archive" "$base/node.exe" "$base/LICENSE") ; cp "$work/$base/node.exe" "$sidecar" ;;`

## v0.15.1 | a Linux bundle carries no musl-only native packages {#linux-no-musl}

- refers-to: stage_desktop, the `case "$TARGET"` after the staged install's `find ... -delete`
- logged: v0.15.1 · 2026-12-16 16:12 EST

FormREC 0.15.0's `linux-x64` build stopped in `build_release` with "failed to run linuxdeploy". 0.15.0 is the first release with `@napi-rs/keyring` (the key store, ../src/HASHOUT_LOG.md), whose platform packages include `@napi-rs/keyring-linux-x64-gnu` and `@napi-rs/keyring-linux-x64-musl`. npm installs both on a glibc machine (npm 10.9.9 installed both into the staged `src-tauri/app` even with `--libc=glibc`). The musl `keyring.linux-x64-musl.node` names `libc.so` as a needed library, and on a glibc system `/lib/x86_64-linux-gnu/libc.so` is a linker script, so `ldd` on that file fails with "invalid ELF header". linuxdeploy runs `ldd` on every ELF file it copies into the AppDir and stops when one fails, which is the step that failed. 0.14.2, without keyring, built.

For a `*-linux-gnu` target the staged `node_modules` loses every package folder whose name holds `musl`, one or two levels down, so scoped packages are covered and `-prune` keeps `find` from walking into what it removes. FormREC ships only glibc Linux builds, so nothing in the bundle loads a musl package: keyring's loader picks `-gnu` on glibc. macOS and Windows targets are untouched; their installs have no Linux packages to carry.

Checked: on the staged install made by `npm ci --omit=dev --ignore-scripts` at 0.15.0 with npm 10.9.9, the lines removed only `@napi-rs/keyring-linux-x64-musl` (the only musl package in it), `ldd` then passed on every `.node` left (keyring's gnu build and node-pty's), and `require("@napi-rs/keyring")` still loaded. With `TARGET=aarch64-apple-darwin` nothing was removed. linuxdeploy itself was not run here, and the fix is not yet confirmed on a runner.

## v0.16.0 | Linux packages come through the family's action {#linux-packages}

- refers-to: ../.github/workflows/ci.yml (both jobs), ../.github/workflows/full-suite.yml
- logged: v0.16.0 · 2026-12-21

The steps that only swapped the apt mirror when Azure's was down are gone. `nodemode-dev/formcompiler/actions/linux-packages` measures the mirrors, takes the fastest and keeps the packages between runs. The test job uses it with no package list: it only chooses the mirror, and the job's own FFmpeg install goes on running beside `npm ci` and the build, which is what saves the time there. The desktop job and the full suite pass their lists, and the full suite passes the pinned Playwright version for its browsers' libraries. The Rust cache is saved by runs on main only, so a pull request reads it and does not push the others out.
