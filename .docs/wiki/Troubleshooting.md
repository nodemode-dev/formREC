# Troubleshooting

Real failure modes, taken from `CHANGELOG.md`, the `HASHOUT_LOG.md` files and the README, each with its fix.

## Running

| Symptom | Cause | Fix |
| --- | --- | --- |
| `./formrec` says "run ./formrec_oc_install first" | no `node_modules` | run `./formrec_oc_install` |
| "Node 22 or newer is required" | an older Node | install Node 22 or newer |
| A walkthrough will not record | Playwright's Chromium is missing | desktop: Help, Install the Recorder Browser...; checkout: `npx playwright install chromium` |
| No MP4 export, no seek index, no GIF | FFmpeg is not found | install FFmpeg, or point `FORMREC_FFMPEG` at it; Preferences, Editing says what was found |
| Captions cannot be burnt in | the FFmpeg found lacks the subtitles filter | Preferences, Editing names it; install a full FFmpeg |
| Local transcription does nothing | whisper.cpp is not on the PATH | install it, or set `FORMREC_WHISPER` |
| A player link an agent gave no longer opens | the links were rotated | ask the agent again; Preferences, Agents, Player links, Rotate is what stopped them |
| A play is refused and the picture stays paused with a reason | the browser refused to play (autoplay rules) | press Play; this is by design (`startPlay`) |
| Get ready says a take is recording in another FormREC window | one take records at a time, so that its guests stay with it; the browser extension's take counts too | stop or cancel it there. A window that closed or crashed lets go within about a minute (two when the display was recorded directly) |
| The studio says a track is not being stored, or its line under Takes, Tracks begins with "retrying" or "not sent" | FormREC could not store a piece of that track; the reason stands beside it, often a full disk | free some space while the take still records: the pieces that wait are sent again |

## Agents

| Symptom | Cause | Fix |
| --- | --- | --- |
| An agent's change never happens | it waits for you in the window; refused after 90 seconds, or at once with no FormREC window open | open FormREC and answer; or Always for that tool in the question |
| A remote agent gets fewer tools | the bridge offers only what you chose (Everything, No destructive tools, Read only, Never offer these tools) | Preferences, Agents, Through the relay |
| The dock's terminals do not open | the terminal add-on could not load | the dock says so; the rest of it still works. Reinstall the app |
| Windows: Claude Code would not start with a first message holding quotes, `&`, `%` or a line break | the command interpreter refused it | fixed in v0.13.0: the message is typed in once the tab is ready |
| `npm run agents:check` fails | tools changed without regenerating the references | `npm run agents:sync` and commit |

## Desktop app

| Symptom | Cause | Fix |
| --- | --- | --- |
| Linux AppImage does not start on Wayland: "Could not create default EGL display: EGL_BAD_PARAMETER" | the AppImage's own libwayland was older than the system's Mesa needs | fixed in v0.14.0; `FORMREC_BUNDLED_WAYLAND=1` keeps the bundled ones |
| Linux app: the studio never gets ready, no microphone or camera | WebKitGTK ships with media streams off | v0.9.0 turned them on for the app's own page (`src-tauri/src/media.rs`); the README still lists it as open, so report it if you see it |
| Linux app: no click highlights in other apps | not available on Linux (no global pointer on Wayland, no libX11 here) | expected; highlights come from the studio page only |
| A system-wide shortcut does not work | another app holds it | Preferences, Desktop app, Shortcuts reports it as not bound; pick another |
| Windows: installing an update stopped on a file in use | the engine (`formrec-node.exe`) was running | fixed in v0.13.0: the installer stops it first |

## Building

| Symptom | Cause | Fix |
| --- | --- | --- |
| Linux build stopped in `build_release` with "failed to run linuxdeploy" | the key store's musl-only package named `libc.so` (v0.15.0) | fixed in v0.15.1: `setup/stage_desktop` leaves musl packages out of `*-linux-gnu` bundles. The HASHOUT log notes linuxdeploy was not run locally |
| Windows build stopped with "unzip: command not found" | the runner's Git Bash lost `unzip` | fixed in v0.14.2: Windows' own `tar.exe` opens Node's zip |
| The AppImage step fails with patchelf missing | Tauri's AppImage needs it | `sudo apt install patchelf`; `setup/build_release` checks before it starts |
| macOS notarization succeeds but stapling fails | Apple's ticket service lags | the script retries every 30 seconds, up to 10 times; run again later |
| `npm run notices:check` fails | a dependency changed | `npm run notices` with the cargo registry filled, and add the `NOTICE.md` row |
| `cargo` not found for `./formrec desktop dev` | Rust is missing | install it from rustup.rs |

## Android

| Symptom | Cause | Fix |
| --- | --- | --- |
| "This is not on Android: FormREC's desktop app has it." | the Android engine serves only part of the API | use the desktop app for guests, Live, sharing, walkthroughs and the full editor |
| The engine does not start and the app says why | the Keystore key that unwraps the data key failed | no fix is documented in the code; clearing the app's storage should give it a new key, with provider keys entered again (untested) |
| The dock lists no Termux agents | Termux permission or property missing | allow FormREC to run commands in Termux and add `allow-external-apps=true` to `~/.termux/termux.properties` |
| Ollama on another computer does not answer | it must listen on the network and be reachable | set its address in Preferences, AI; the app allows cleartext for it |

## Related

[[Getting-Started]] · [[Desktop-Shell]] · [[Android]]
