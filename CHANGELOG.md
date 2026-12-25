# Changelog

FormREC's releases, newest first. Versions are X.YY.Z; the release commit is last in its pull request and moves every version site together (`tests/version-sites.test.ts`).

## v0.16.2 · 2026-12-25

A fix release: recordings that could be lost, cut short or stuck, and live streams that fell out of step.

### Changed
- One take records at a time. While a take records, Get ready in a second window and the browser extension say so instead of starting another one. Before, this ended the recordings of everybody who had joined as a guest.
- The take stops and waits for Save when you press Stop sharing, or when the camera of a camera take is unplugged. When another source goes away (the microphone, the camera beside a shared screen), the rest goes on recording and the studio says what is missing. Guests are told the same about their own devices. Before, the studio went on saying Rec.

### Fixed
- When the disk is full or a write fails, the studio says which track is not being stored, and sends what is missing again. Before, it went on counting and everything after that moment was lost. Voice master, the phone apps and the hosted recorder keep every piece the same way.
- A take longer than six hours can be saved. Clicks and drawings work up to 24 hours into a take; before, they stopped at ten.
- A long title, hundreds of marks with long notes, more than 20 code lines or a code line FormREC cannot read no longer makes Save fail for the whole recording. The fields stop at their limit, and a line that cannot be read stays in the box with the reason.
- A take whose save failed, or that you stopped and left for another page, can be recovered under Takes, Unsaved takes. One whose window closed while it recorded can be recovered or discarded after two minutes. Before, this worked only after a restart.
- A new take waits until a guest has sent the last pieces of the one before.
- The browser extension can record into FormREC again, and a take paused there is saved at its real length.
- Recording the display directly on Linux with X11 works again, and so does a phone over USB or adb.
- Live: sound and picture stay together after a pause. Before, they could be seconds apart until the stream ended.
- Live: going live in the middle of a take shows what is happening now. Before, the stream played the take from its beginning.
- Live: a destination that reconnects comes back at the first try more often, and a still screen no longer holds the stream back after a pause.
- Pressing Stop or Restart twice no longer shows "cannot stop: the take is stopped".

## v0.16.1 · 2026-12-23

A small fix release: right-click in the window, and keys and buttons that could end a recording.

### Fixed
- Right-clicking the window no longer opens the browser's menu (Back, Refresh, Save as, Print), the floating camera and controls and the team player included. Text fields and the terminal keep Cut, Copy and Paste.
- Ctrl+R, Ctrl+Shift+R, F5, Alt+Left (Cmd+R, Cmd+Shift+R and Cmd+[ on a Mac) and a mouse's Back button do nothing while a recording is running or not saved yet. Before, Alt+Left ended the take at once, and a reply being recorded to a comment was lost on Refresh.
- Desktop app: closing the window, or choosing Quit in the tray or the macOS menu, asks first while a recording is running or not saved yet, and says where the take waits. Before, the window closed at once.

## v0.16.0 · 2026-12-21

FormREC starts its MCP server with the same words as every other Form app, keeps more of what is secret encrypted, and its window gains the family's side panel, lists and themes.

### New
- `formrec run mcp` starts the MCP server, as in every Form app (`formrec-desktop run mcp` with the installed app). `formrec mcp` keeps working, so nothing you connected needs changing. `formrec run mcp --check` prints the version and the number of tools.
- The side panel can be made wider or narrower by dragging its edge, and hidden or shown with the arrow on it. FormREC remembers both.
- Three more themes: Studio Dark, Cocoa and Light (family). All 26 of the Form family's themes are now there, beside FormREC's own.
- Preferences, Agents: Show agent dock tour again.
- Settings, AI shows the last four characters of a saved key.

### Improved
- Every choice list opens in the theme's own colours, and long ones have a search line. On Android the system's lists stay.
- Preferences can be moved by its title and remembers where you put it. Ctrl or Cmd and comma closes it again.
- The agent dock's tour shows once, the first time you open the dock, and does not come back when you close the dock during it.
- Opening Settings, AI no longer asks the system keychain, so macOS does not ask for your password there.

### Changed
- Passwords and tokens for email, Zoom, integrations, live destinations, analytics, meeting accounts, viewer sign-in, the relay and the tunnel are now kept in encrypted files. What you saved before is encrypted at the next start. If you go back to an earlier version, enter them again.

## v0.15.1 · 2026-12-16

0.15.0's Linux build stopped while bundling. 0.15.1 carries everything in 0.15.0.

Fixed:

- Linux build: the AppImage step stopped on the key store's musl library, a copy built for other Linux systems that a standard Linux system cannot check. The Linux bundle now leaves it out and keeps the standard one, which is the one FormREC loads.

## v0.15.0 · 2026-12-15

FormREC comes to Android, gains a choice of language model providers, and draws its own titlebar on Linux and Windows.

### New
- Android: FormREC for Android 14 or newer records the screen, the front or back camera, or the screen with the camera as a bubble, with the microphone, from the Studio; keeps the library, plays every recording in FormREC's player, and answers Ask. Android asks before every screen take, and a notification with a Stop button shows while it records.
- Android: the camera effects (mirror, touch-up, auto light, background blur or picture, colour filters, the avatar) work in View, Camera and effects, and a camera take can be recorded through them. The bubble layout and the Noise filter work in the player.
- Android: Transcribe makes a transcript on the device with Whisper, on the GPU when the device has WebGPU. The speech model (about 80 MB) is downloaded once, after you agree. Captions, transcript downloads and Ask use it.
- Android: the editor trims the start and end of a take, cuts ranges out of it, splits, moves and removes spans and keeps versions, then exports the edited take as MP4 through Android's save sheet. Cuts land on the exact frame.
- Android: File, Save to This Device and every download in the window open Android's save sheet, and a video another app shares with FormREC becomes a recording.
- Android: the agent dock starts Claude Code, Codex, OpenCode and Grok Build in Termux when they are installed there, lists Ollama when a server answers at its address, and explains the two Termux steps until they are done.
- Settings, AI offers OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or your own OpenAI-compatible provider, each with its address, key and model, and lists the provider's models to pick from.
- The agent dock adds OpenCode and Ollama. Ollama opens with the model chosen in Settings, AI, or is shown as the provider when only its server is reachable.
- Linux and Windows: FormREC draws its own titlebar with the menus, the title, minimise, maximise and close, and the window resizes from every edge. On Linux, Preferences, Appearance, Titlebar can use the desktop's titlebar instead.
- The menu bar gains Edit and Window menus.

### Improved
- Provider keys are kept in the system keychain, or in an encrypted file readable only by you where there is none; keys saved by earlier versions in plain files are sealed and the plain copies removed.
- When FormCut is not running, Open in FormCut says where FormPortal installed it, reading FormPortal's apps folder even when you moved that folder, or that FormPortal has no FormCut install.

### Changed
- macOS: the menus are always in the menu bar at the top of the screen; the Menus in Window choice is gone.
- Settings, AI has an Assistant switch: on, Ask answers with the language model; off, the default for new installs, it answers from your recordings on this computer. A computer that already had an Anthropic key keeps answering with it.
- Grok is called Grok Build everywhere.
- The phone companion app (the one that sends a phone's screen to FormREC on a computer) is now FormREC Companion, `ai.nodemode.formrec.companion`, so it installs beside FormREC for Android.

### Known issues
- Android: guests, Live, agent walkthroughs, the MCP server and the editor's tools beyond trim and cuts (clips, music, frame, noise reduction, replaced speech, burnt-in captions, the camera bubble in an export, WebM, GIF and sound-only exports) need FormREC's desktop app.

## v0.14.2 · 2026-12-12

0.14.1 was never published: its Windows build stopped before bundling. 0.14.2 carries everything in 0.14.1.

Fixed:

- Windows build: the Windows build machine no longer has `unzip`, so staging the bundled Node runtime stopped. The build now opens Node's zip with Windows' own `tar.exe` when `unzip` is missing.

## v0.14.1 · 2026-12-11

Fixed:

- In a browser tab at 125% or 150% interface size the window's layout now follows the size: at 150% in a 1280 px tab the sidebar becomes the icon rail, and Home's Start card puts its buttons under the text instead of squeezing the text to one word per line. The desktop app, which zooms the whole window, is unchanged.

## v0.14.0 · 2026-12-11

Added:

- The Linux AppImage adds FormREC to your desktop's applications menu the first time it starts, with its icon, and keeps the entry pointing at the AppImage when you move it. A notice says so once, with a Remove button, and Settings has an Applications menu switch next to Menus in Window to turn it off or on again. The deb installs its own entry, as before.

Fixed:

- The Linux AppImage starts on Wayland desktops whose Mesa needs a newer libwayland than the one the AppImage carries ("Could not create default EGL display: EGL_BAD_PARAMETER"). It now uses the system's Wayland libraries, as every other Form app's AppImage does. `FORMREC_BUNDLED_WAYLAND=1` keeps the AppImage's own.

## v0.13.0 · 2026-12-11

Added:

- Grok is the fifth agent program. The agent dock opens Grok Build in a tab beside Claude Code, Codex, Cursor and Antigravity, says whether it is installed, and gives its tab FormREC's tools through a private `.mcp.json` in the tab's own folder, taken out when the tab closes.
- Install buttons. A program that is not on this computer has an Install button in the dock's note and in More agents: one click runs the maker's own installer in a dock tab, with the command shown at the top, and the program opens there when the install finishes. Install Claude Code, Codex, Cursor, Antigravity and Grok are also commands in the window, and an agent that runs one is asked about first. The install lines are each maker's official ones for macOS and Linux and for Windows (Claude Code's native installer replaces the npm line).
- The dock opens on Claude Code when it is installed.
- 26 themes: FormREC's own System, Dark and Light, and 23 of the Form family's, among them FORM-DARK, AMOLED Black (true black everywhere) and five more light themes, in Preferences, Appearance, All themes and in View, Theme. New windows start in FORM-DARK with the FormREC accent, violet `#b06cf0`, which joins the accent list. A theme and accent you already chose stay as they are, and you can switch at any time.
- Text on the accent colour (primary buttons, selected tabs, badges, highlighted menu rows) is black or white, whichever reads better on the accent you choose.
- Interface size: Preferences, Appearance has presets from 75 to 150% and any size from 50 to 200%, and View has Zoom In, Zoom Out and Actual Size (Cmd or Ctrl with +, - and 0). The desktop app uses the window's own page zoom, so text stays sharp; the size is applied before the window shows.
- The side panel's header reads FormREC by nodemode.ai, with the version.

Fixed:

- Windows: a first message for Claude Code that the command interpreter would refuse (quotes, `&`, `%`, a line break) is typed into the Claude Code tab once it is ready instead of failing the start; a program path and a file path that both have a space use Windows short names when the program has to go through the command interpreter.
- Windows: installing an update or uninstalling stops FormREC's running engine (`formrec-node.exe`) first, so the installer no longer stops on a file in use.
- A terminal opened after an install tab is numbered from the terminals you opened.

Changed:

- The README's status badge reads Live with the version; the phone apps' READMEs say they are built and released.
- CI: the full test suite (`.github/workflows/full-suite.yml`, about an hour) runs only when a maintainer starts it by hand, no longer on every push to main or every night. Pull requests still run the critical suite (`ci.yml`, unchanged).

## v0.12.0 · 2026-12-03

- The Mac app finds Claude Code. Opened from the Finder or the Dock, a Mac app only sees the system's few program folders, so the agent dock and Settings, Agents said Claude Code was not installed when it was. FormREC now looks the way FormDeck and FormVis do: its own PATH, then the usual install folders (npm's prefix, Homebrew, nvm, fnm, asdf, mise, volta, bun, pnpm, `~/.local/bin`, `~/.claude/local`), then your login shell's PATH, asked once and kept. Claude Code, Codex, Cursor and Antigravity tabs start with that PATH, so an npm-installed program also runs. The dock checks again when the window comes back into focus, so installing one while FormREC is open is picked up. Windows also reads its registry Path and npm's folders.
- Two new demos, first on Home and in the sidebar's Learn rows: a FormVis tour and a FormPortal tour. Each has the app's video as the screen track, a narrator bubble, a voice-over in FormREC's own Kokoro voice, the video's own sound on a second track, chapters at the moments each feature appears, captions, a transcript and comments that jump to their moment. They are built from the promos on formai.tools; `demos/README.md` shows how to rebuild them from the full YouTube walkthroughs with one command.
- Agents can do everything you can in the window. Every page, the tour, the player (play, pause, seek, panels), the recording menus, every Preferences control, every control on the open page and every menu row is a typed command that Claude Code and the other agents can list and run (`formrec_window_commands`, `formrec_window_command_run`), from the dock, `formrec mcp` and `formrec mcp --http`. Any tool can run as a background job to poll. What an agent changes shows at once in the open Library, Home or player; the studio and the editors are never redrawn, so unsaved work is safe.
  - Deleting, publishing or sharing outside this computer, and the camera, microphone and screen ask you every time, for every agent, the dock's included. An agent cannot change its own consent setting, and read-only access stays read-only.

## v0.11.0 · 2026-12-02

- A natural voice, built in: Kokoro, the same voice FormCut and FormMorpheus speak with, in place of the robotic Flite and eSpeak voices.
  - Settings, Voice sets it up once: FormREC makes a Python environment of its own in the data folder (`voice/runtime`, from Python 3.10 to 3.13 on this computer) and downloads the Kokoro-82M model, about 340 MB, from the kokoro-onnx release on GitHub into `voice/models`, keeping it only when both files match their pinned SHA-256. A stopped download resumes. After that it works offline. Cancel and Remove are there too, and a computer the voice cannot run on (32-bit, Windows on Arm) is told so in the section.
  - 54 voices, American and British English first; the default is Heart (`af_heart`), as in FormCut and FormMorpheus, with a speed from 0.5 to 2.
  - Nothing GPL ships with FormREC: the runtime's phonemizer and eSpeak NG are installed by your own Python into that folder and run as a separate program, as in the other two apps. NOTICE.md lists the model and the runtime.
- Voice-over for any recording: the player's Voice-over tab makes one line per chapter from its text (a walkthrough's `say`, the Script mode's paragraphs), lines from your notes, and lines you add at a time. Each line starts at its chapter, can be listened to, edited and made again on its own, and says when it is not made yet, has changed or runs past its chapter. A recording can have its own voice and speed, and a line its own.
  - The lines play in step in the player and the editor, and are mixed into every export and the share renditions, with the recording's own sound lowered under each line (Settings, Voice: Duck, the ducked level, and Even loudness at -16 LUFS). Captions from the lines are at `/api/voiceover/<id>/captions.vtt`.
  - The Studio has a Voice tab with the voice, the speed and a preview.
  - MCP: `formrec_list_voices` and `formrec_voiceover` (124 tools).
  - Replace with speech in the editor and the AI avatar's voice-over speak with the built-in voice. `FORMREC_TTS` still names a program of your own.
- The demos speak with Kokoro: the podcast episode (Juno with Heart, Theo with Michael) and the studio take (Mara with Heart, Ada with Bella), at -16 LUFS.
- The Studio, and Screen, Camera and Audio only, without the long scroll: the tools are in an inspector with an icon rail (Source, Display, Phone, Camera, Sound, Scene, Prompter, Voice, Guests and captions, Live stream, Distractions, Takes), one group at a time, and each page remembers its last tab. Source, camera, microphone and Record are on screen at 1440 by 900 and 1280 by 800. The stage shows the preview, or what to do first with a Record now button; Screen shows the preview's size and frame rate, Camera has framing guides, and Audio only is a large scrolling waveform with the peak level.
- The Form shell, finished:
  - The top bar ends with the agent button and FormPortal's gear, as in every Form app. The agent button opens and closes the agent dock and shows when it is open.
  - Preferences floats over the window with its sections in a rail at its left and the wire to the open section, one section at a time; Esc or a click outside closes it.
  - The agent dock shows: Preferences, Agents, Show the agent dock, View, Agent Dock and Cmd+J (Ctrl+J elsewhere). An outside agent's call that changes something waits for your Allow once, Always or Deny in the window, and Preferences, Agents lists what you allowed. Ask is the default: with no FormREC window open, an outside agent's changes (through `formrec mcp` or `formrec mcp --http`) are refused with what to do, until you open FormREC or set Outside agents to Allowed; reading still works.
  - On macOS the window's content starts right of the traffic lights.
- FormREC is the name a person reads everywhere: the tour's narration and captions, the browser extension, the Android and iOS apps, the Figma plugin, the form.md connection, the integrations' names and labels (their API names, ids and headers are kept), the launchers, the notices and the guides.
- The tour (A tour of FormREC) is recorded again on the new Studio, now 87.4 s with nine chapters, and speaks its captions with Kokoro's Heart voice at -16 LUFS.
- Checks, run on Linux only:
  - the type check of the server and the window, `npm run build`, `npm run notices:check` and `npm run agents:check` (124 tools) pass;
  - the test files for what changed pass one at a time, among them demos, edit-api, ai-voice, agents, mcp-tools, mcp-new-tools-audit, notices, version-sites, renditions-edit, share-export, avatar-export, edit-web, edit-e2e, studio-e2e, studio-proof-e2e, voice-master-e2e, e2e-studio, studio-slides-e2e, live-e2e, desktop-native-panels, player-controls-e2e and the shell's browser tests; the full suite was not run;
  - the window was checked in Chrome with the CPU slowed four times, at 1440 by 900 and 1280 by 800, dark and light: no layout shift on load, on opening Preferences and switching its sections, on switching the Studio's tabs, when the preview starts and when the dock opens and closes;
  - the voice was checked by measurement, not by ear: the demos' and the tour's lines start at their caption times, at -16 LUFS without clipping, and an export carries the lines at the chapter times with the recording 12 dB lower under them.
- Known issues:
  - macOS was not run: the traffic-light inset, the native menu bar and its Cmd+J and Cmd+, were checked with a stand-in for the desktop bridge only.
  - The built-in voice was run on Linux only; its Windows and macOS Python paths follow FormMorpheus's and were not run.
  - The macOS Shortcuts FormREC runs for Do not disturb keep their names "FormRec Focus On" and "FormRec Focus Off", because people made them under those names.
  - The voice-over's cues are offered as captions at their own address; burnt-in captions on export still come from the transcript or captions.vtt.

## v0.10.0 · 2026-12-01

- The Form shell, so FormREC looks and works like the rest of the family:
  - A menu bar with the FormREC, File, View and Help menus. Every menu opens just under the bar and never over it, a menu longer than the window scrolls with a small hint at its foot, and the arrow keys, Home and End reach every row. On macOS the same menus are the system menu bar; View, Menus in Window (or Preferences, Appearance) keeps them in the window instead, from the next start.
  - Home has four actions: New recording, New walkthrough (connect an agent over MCP), Go live (the Studio's Live panel) and Open library, with your recent recordings under them. Cmd+Shift+1 (Ctrl+Shift+1 elsewhere) goes there from any view.
  - One Preferences window (Cmd+, or Ctrl+,) in place of the Settings dialog: a list of sections from Appearance, General, Guests, Library and Agents through Studio, Effects, Transcripts, Sharing and Relay to About. Appearance has the theme, a new accent colour and Menus in Window. What each setting stores is unchanged.
  - The agent dock: View, Agent Dock (Cmd+J or Ctrl+J) opens terminal tabs for a shell, Claude Code, Codex, Cursor and Antigravity at the foot of the window, says whether each program is installed, and has Ask your recordings as its Chat tab. Preferences, Appearance shows or hides it. The terminals run on a prebuilt terminal add-on (`@lydell/node-pty`, MIT); where it cannot load, they answer that plainly and the rest of the dock keeps working.
  - The Form look: the family's tokens and glass on menus, popups and panels, no scrollbars, one layer scale for the title bar, menus, dock, dialogs and toasts, and light and dark as before. The recorder's own red, meters and overlays keep their look.
  - The app is named FormREC wherever a person reads it: the window, the app bundle (`FormREC.app`, `FormREC.AppImage`), the installer and the file types. The command, package, MCP tools and data folder keep the lower case `formrec`.
- Recording, merged since 0.9.0 and released for the first time here:
  - A phone as the take's picture: the Studio's Phone panel lists Android phones and emulators (through `adb`, never bundled), booted iOS Simulators and the AirPlay mirror window, and in the desktop app on a Mac an iPhone or iPad over USB; it says what is missing and how to fix it. The scrcpy server (3.3.1) is downloaded at first use and accepted only with its published SHA-256. A phone recording can be narrated over, laid out on export (portrait with a blurred fill, a device frame, beside the camera) and imported, and the phone page can send a video already on the phone.
  - Voice master: a microphone preset that turns off echo cancellation, noise suppression and auto gain, asks for mono 48 kHz 24-bit, offers eight seconds of room tone and saves a lossless WAV beside the Opus track.
  - Levels you can see: a dBFS meter under the stage and a compact one in the record bar, with a target band, a peak hold, a clip light and count, plain hints and a level check before the take; the clips are listed when the take stops.
  - Script mode: load or paste a script, read it one paragraph at a time, and Space drops a chapter for each paragraph with its words as the chapter's text.
  - Export with sound joins the camera or the screen with the microphone in one H.264 and AAC MP4 that QuickTime plays. The player's Tracks list says which files are pictures only and which are sound only, and a Capture panel shows what the browser applied to each track, the size asked for and delivered, and every file of the take.
  - The Studio's microphone and camera lists follow the hardware: they refill when a device is plugged in, when the window is shown again and after permission is granted, and Refresh devices rebuilds them. `formrec_studio_refresh_devices` does the same for an agent.
  - Player links: a link an agent gives for a recording opens that recording's player and nothing else, with a key for that one recording and never the app's own token. Preferences, Agents, Player links, Rotate (or `formrec url --rotate-player-links`) stops every link given so far.
  - Windows: connecting an agent (Preferences, Agents, or `formrec agents install`) runs the agent program's command without `cmd.exe` where an npm shim can be run directly; an argument `cmd.exe` would treat specially is refused with a plain message.
- 122 MCP tools, one more than 0.9.0: `formrec_studio_refresh_devices`.
- A third demo and 41 templates:
  - A podcast episode with two speakers opens beside the tour and the studio take, from Home, the sidebar's Learn list and Help: a short show with a host and a guest, each voice and camera on its own track, captions that name who speaks and a chapter for each part. It is made with FFmpeg alone, with invented names (`node scripts/make-podcast-demo.mjs` remakes it).
  - `templates/` lists 41 starting points in `templates/index.json`: 26 scripts for the Studio's Script mode (product demo, bug report, code review, onboarding, weekly update, sales intro, podcast intro and outro, interview questions, course lesson and more), and 15 walkthroughs of FormREC's own views with each step linked to its code (`formrec validate templates/walkthroughs/FILE.json --codebase .`).
- Licences: `THIRD-PARTY-NOTICES.txt` carries the full licence texts of everything the app ships or downloads, travels with the desktop app and the relay image, and is shown in Preferences, About; `npm run notices:check` keeps it exact.
- Fixed:
  - the share page changed the picture's source under a viewer when a larger quality finished, so the next range request failed; it now names the height it plays;
  - pressing pause while a quality was loading started playback instead, and the end of the swap resumed whatever the person had chosen; the page now keeps the choice and applies it when the new source shows;
  - a walkthrough chapter could start seconds before its page, because the runner's baseline picture drew a clipped frame into the recording that looked like a page change; the capture is held while the baseline is taken;
  - the window could paint a half-parsed title bar under load, with the View menu's button empty, and the menu moved when the rest arrived; the first paint now waits for the shell;
  - team folder sync: file names and folders another computer lists are followed only inside the recording's own folder, short Windows names, names that differ only in letter case, control characters and links are refused, and a file is staged privately, checked by its bytes and placed in one step, so a failed step cannot leave a file missing;
  - player links stopped working when their secret file was damaged or the file system could not make hard links; a damaged file is now replaced, and where no secret can be kept an answer still arrives, with a link that has no key and no token.
- Checks, run on Linux only:
  - the type check of the server and the window, `npm run notices:check`, and the desktop shell's `cargo fmt --check`, `cargo check --locked` and `cargo test --locked` (39 tests) pass;
  - the Linux release build (`setup/build_release --target x86_64-unknown-linux-gnu`) runs to the end, and its AppImage was started under a virtual display: the window is named FormREC and shows Home with the menu bar, the server answered, and a terminal opened through the dock's route ran a command and returned its output;
  - the menus were measured in Chrome with the CPU slowed four times at four window sizes (just under the bar, at most three quarters of the window tall, bottom inside the window), and Home, Preferences, the accent and the dock's row showed no layout shift under the same slowdown;
  - the full test suite ran before the last pass that spelled the name FormREC in the server's pages and messages: 247 of 359 files and 2250 tests pass, and 103 files and 9 tests fail, all of which also fail on the code before this release; 98 of those files need Playwright's Chromium 1254 and the machine used has 1243, so the real-browser tests are not part of this result. After that pass, the 27 files whose text it changed, and a second batch on the MCP tools, the agents kit, the phone server, the integrations and the workspaces, were run again and pass except the files that need that Chromium, and `npm run agents:check` passes with 122 tools;
- Known issues:
  - the macOS and Windows desktop apps were not built or run for this release by the people who made it: the macOS system menu, signing and notarisation, the Windows installer and the terminals' Windows path (ConPTY) are written and read but not run;
  - the dock's Claude Code, Codex, Cursor and Antigravity tabs were not run with those programs installed, and no take was recorded in the AppImage's window;
  - the bundled tour demo's video, and its title, are from the 0.9.0 recorder and still show the old window and the name FormRec.
- Under the hood: CI runs the suite as four shards with merged coverage, installs FFmpeg and poppler for the media tests, and no longer fails when the Azure apt mirror is gone; the desktop build loads the terminal add-on while staging and stops if it cannot, and leaves debug symbols out of the app.

## v0.9.0 · 2026-11-11

- Beyond Loom, each checked against Loom's own pages in `docs/beyond-loom.md`:
  - A live link: while a take records, viewers watch it at `/l/<liveId>` on this network and through the tunnel, behind a link, a password or a list of people, answered by the same gates as a recording's share page. The picture is HLS with fragmented MP4 segments from the feed the destinations already get, played with a loader of our own and no new dependency. The delay is about 8 to 12 seconds (11.5 measured once on an idle machine). When the take ends the link shows the recording's share page if it is shared with the viewer, else that the live ended. The relay does not carry the live link. Loom's live screen recorder page says Loom does not offer live streaming.
  - Live streaming, changed: the stream key is no longer in FFmpeg's command line or environment. FFmpeg publishes to a one-use loopback forwarder, and FormRec connects to the real server itself (doing the TLS for rtmps) and puts the real key in the RTMP commands. RTMPS was run through a local TLS front. A paused take no longer stalls the stream: a slate keeps the feed and the link going on one growing clock. No vendor's real ingest was reached.
  - Demos from a person's recording: a studio or extension recording becomes a click-through demo, with a hotspot at each recorded click and, when there are no chapters, a step for each click.
  - Demo insights: views, completion, button clicks, hotspot against Next, and for each step how many viewers reached it and stopped there. Loom's analytics are per video and per call to action.
  - Translated demos: step words, the title and the end card in each language the recording's transcript has, picked by the viewer or `?lang=`.
  - Variants: a walkthrough that declares `{{variables}}` is recorded once for each row of a JSON or CSV file (`formrec variants`, `formrec_variants`, the Variants panel), each a recording of its own linked to its source; no variable may carry a secret. It is not Loom's personalised video, which made copies with text to speech and whose audio variables Loom's page says are deprecated from 30 September 2026.
  - Bridge scope: the owner chooses what a remote agent reaching this computer through the bridge is offered: everything (the default), no destructive tools or read only, plus tool names never offered.
  - Wider redaction: chapter titles and a step's words, comments (also in notifications and the activity log), the captions files exports leave, digits said aloud, and a key split over neighbouring text on a page. The cover on the page has a switch: Settings, Redaction, `formrec record --no-redact` and the record tool's `autoRedact`.
- Picture guides, parity with Loom's document workflow and further in reach: a recording with steps becomes a guide with a picture for each step, its box drawn in, as a web page, Markdown with an images folder (zip), a PDF, a form.md page with the pictures uploaded, or a Confluence page. The Guide action and `formrec_picture_guide`. Not run against a real Confluence.
- Proven on this machine and fixed where it failed:
  - The browser extension with real input: real clicks and key presses in the recorded tab, across a same-site navigation and a service worker stopped twice, arrive, and nothing from a password field is kept (5 of 5 runs).
  - The desktop shell checked for all four targets, and the Linux AppImage built and run, with the X11 native display feed proved inside the built app.
  - That run found the Linux app's window had no microphone or camera, so its studio could never get ready: the app now turns on media streams in its webview and allows the microphone and camera for its own page only. Tauri's AppImage step had failed because patchelf was missing; `setup/build_release` now says so before it starts.
  - It also found that WebKit's recorder (the Linux app's webview, and Safari's) writes only MP4: a track may now be WebM or fragmented MP4, decided by its first chunk, and the recorders fall back to MP4 where WebM is not supported. Recorded replies, video requests and the SDKs still take WebM only.
- A play the browser refuses leaves the bar and the picture paused, with the reason over the picture, everywhere a player starts.
- The live viewer page says plainly when a browser cannot play the live picture, and a take's destinations can be stopped and started again while its live link stays on.
- 121 MCP tools.
- Fixed:
  - the bridge returned player links that carried the owner's run token to remote agents (from `formrec_get` and `formrec_open`); it now returns no player link (older than 0.9.0);
  - `formrec_transcribe`, which can replace a corrected transcript, is marked destructive, and `formrec_profiles`, marked read only, no longer writes on first read;
  - the recorder browser was reported as not installed with Playwright 1.65, so PDF guides could not run;
  - a click on a link in a tab the extension records was lost when the page unloaded, and under load the first recorded chunk could be one byte, which saved the take with no video track and no message;
  - a redacted comment was left in notifications and the activity log;
  - a variable in the scheme or host of an absolute address could send a variants run to another site, and key-looking and private values appeared in a variant's results and errors;
  - the key forwarder bounds half-sent commands and ends an attempt when the server answers nothing for 30 seconds;
  - a picture guide's text could start Markdown structure or carry a control character, its PDF could load remote pictures, and a publish that failed half way did not say so;
  - drawings made while recording are timed on the take's own clock, so a slow stop no longer ends one after the recording;
  - the phone page holds a too-short first chunk until it carries the whole header, and a refused first chunk is shown as not sent, with the reason;
  - stopping a take's destinations also ended its live link;
  - the caption plate shifted when a cue changed from two lines to one;
  - `annotate-e2e` and `player-controls-e2e` no longer fail under load;
  - in the views: a refused variants run lost its message, the demo editor's language rows were cut off at 1190 wide, the Redaction switch looked like a browser checkbox, the live page's note was unreadable in the light theme, and the demo's language picker ran off a phone's screen.

## v0.8.0 · 2026-11-11

- Beyond Loom, each checked against Loom's own pages in `docs/beyond-loom.md`:
  - Interactive demos: a walkthrough becomes a click-through demo with a picture per step, a hotspot on what the step clicked, its words as a callout, keys and an end card with the call to action. Edit it in the app, share it at `/i/` behind the video's privacy on this network, a tunnel or the relay, embed it, or export a zip that works offline.
  - Automatic zoom: suggestions from a walkthrough's clicks and typing and from the clicks the studio's tab and the browser extension recorded, previewed and applied from the player's Zoom tab and drawn by exports. Loom lists auto-zoom as coming soon.
  - Automatic redaction: the walkthrough recorder covers passwords, card and one-time-code fields and anything that looks like a key, token, card number or email before a frame is captured, in iframes and shadow roots too, plus a `redact` list of targets. The Privacy panel finds and removes secrets in the transcript, captions, AI outputs and the recording's title and summary, and with Tesseract it reads the frames and suggests blurs.
  - Live streaming: a studio take goes live to YouTube, Twitch, LinkedIn, Facebook or any RTMP or RTMPS server while it records, showing what the player shows. A failing destination retries and never stops the recording; keys are write-only.
  - Short clips: highlights from the transcript, chapters and viewers become 9:16, 1:1 or 16:9 clips of 15 to 60 seconds with word-timed captions, the screen above the camera when vertical. Each clip is a recording of its own.
  - Keystrokes on screen: shortcuts and named keys from walkthroughs and, when turned on, from tab recordings in the extension; never the characters typed and never a secret. A player layer, a share-page layer the owner turns on per video, and keycaps in exports.
  - Scene chapters: chapter suggestions from screen changes, named from the step or the words at the top of the frame.
- Loom's October 2026 changes, matched: object tools for agents like Loom's MCP V2 (list, the content of up to 20 recordings and meetings in one call, share with people, comment or react, folders), and a prompt for an agent sent to Jira as a work item assigned to an agent or a person. 119 MCP tools.
- form.md: Settings, Integrations, form.md has a "Video in the page" choice. The video itself puts the recording's MP4 in the page as a video block that plays there, uploaded again only when the recording changed; over form.md's limit, or if the upload fails, the page keeps the card and says why.
- One player bar: the share page (`/v/`, `/e/`, `?embed=1`) runs the app's own control bar and keys, so the picture and the bar fit the window, the bar fits a phone and a small embed, and full screen keeps the controls. Checked in Chromium and Firefox at 1190 by 628 and 1440 by 900.
- Linux X11: the desktop app's Display panel records the chosen monitor directly with FFmpeg, started, paused and stopped with the take, with no system picker. Wayland, macOS and Windows keep the picker.
- Proven again on a build machine: the iOS shared code with Swift 6.4.2 (clean under strict concurrency checking) and the Android app's client and upload worker against a real FormRec.
- Each walkthrough chapter keeps its action, the action's time and the target's box.
- Fixed:
  - the app shell no longer shifts when it is painted before it is fully parsed (the cause of 0.7.0's one layout-shift failure under load);
  - the Shared list's columns no longer resize when its rows arrive;
  - a share page's static export now carries every file the page loads;
  - the password gate's Watch button lines up with its field;
  - the Integrations note no longer says FormRec sends no mail itself;
  - the studio's hidden-controls hint no longer slides when the status changes from Ready to Recording;
  - tests wait on state instead of fixed sleeps in eight suites.

## v0.7.0 · 2026-11-10

- The player's own control bar: the library player and the demos no longer use the browser's controls. Before, a 16:10 recording spilled out of its 16:9 box, which cut off the bottom of the picture and the controls, pushed the captions high and left Firefox's "Pop out this video" toggle in an odd place.
  - The picture now fits a box of the recording's shape.
  - One bar sits under it, the same in Chromium, Firefox and WebKit: play, the time, a scrubber with the chapters marked (hover shows the time and the chapter), volume, captions, speed, picture in picture and full screen.
  - The bar uses the share page's keys (K or Space, J and L, the arrows, M, C, F, P, < and >).
  - Captions sit low on the picture and scale with it, and the captions button is in the bar, so demos have it too.
- form.md replaces Notion. form.md is the Form family's workspace for people and agents.
  - Settings, Integrations, the Apps list, the Send to menu and the MCP tools offer it where Notion was. The connection is form.md's address (this computer, the local network or https), a write-only personal API token, a workspace chosen from form.md's list and an optional parent page.
  - Publish to form.md makes a page titled by the recording. The page has the share link as a card, the summary, chapters as timestamped links, tasks and, if chosen, the transcript. Sending again updates the same page, and the page link comes back.
  - Tested against a real form.md server. The Notion page publisher and the Notion Link Preview app are removed.
- SAML sign-in from the identity provider's app tile (Okta, Entra), off by default per connection, with every check of the sign-in started here. Single logout both ways: signing out ends the session here, then at the provider; a signed logout request from the provider ends the sessions it names.
- The Form family's launchers, where the rest of the family keeps them, each with a `.bat` twin for Windows:
  - `formrec`, `formrec_oc_install` and `build_app` at the root;
  - `web/boot_frontend` and `web/oc_install` for the client;
  - `tools/boot_backend` and `tools/oc_install` for the server.
- Checked on a build machine:
  - the desktop shell compiles and is clippy clean for Windows, both Macs and Linux;
  - the Linux controls window opens at its 56-pixel height;
  - the iOS app's shared code builds and is tested on Linux against a real FormRec;
  - the browser extension recorded a real tab.
- Fixed:
  - a tab recorded by the extension kept only its first second;
  - the iOS shared code had a data race;
  - SAML sign-in records that cannot be read now pause single sign-on instead of being taken as empty;
  - a sign-in from an app tile is refused once it is more than five minutes old;
  - `docs/api.md` shows the Google and form.md routes whole.

## v0.6.0 · 2026-11-10

- Three more Loom rows done the way Loom does them, so the parity table has 269 done, 12 local equivalents (each needing hardware or a vendor's approval this project cannot test with, or not applying to a plan-free app), 8 not applicable and none partial or missing. An independent audit checked every row 0.6.0 moved.
- SAML 2.0 single sign-on per verified domain on the relay, beside OpenID Connect: IdP metadata from a URL or pasted, SP metadata to copy, up to six signing certificates, signed assertions required, and audience, destination, recipient, InResponseTo and replays checked. Tested against real signed samples and every attack in the contract, also across restarts of a sealed relay.
- Everything the relay keeps is sealed at rest with the seal key, not only media: settings, people, sign-in, OAuth, SSO and SAML state, SCIM, team spaces, apps, mail, the journal and staged uploads. Plain files are sealed in place at start, and a wrong key is refused. The changes journal compacts instead of failing at 64 MiB, and a computer that fell behind gets a full pull that brings back what it missed, call-to-action clicks included.
- Switching workspaces is live: the title-bar switcher and Settings, Profiles close the running app completely and open the other workspace on the same port, and the page moves to it in the same window. A recording in progress blocks the switch.
- Slides: each slide change while recording or paused becomes a chapter named after the image, and PageDown, ArrowRight and Space or PageUp and ArrowLeft step the slides; a Live Rewind that trims off a slide change keeps the right chapter.
- Exports draw what the player draws: the camera bubble's frame (ring, thick ring, glow, double) and text callouts that fade in and out. A landscape (16:9) camera bubble joins the shapes in the studio, the player, the desktop and extension bubbles and exports.
- The desktop app was built and run on Linux for the first time, which fixed a staged app that could not start (it was missing `dist/shared`), floating windows that opened at 800 by 600, and AppImage paths leaking into the system programs that hide icons and silence notifications. The Android app was built, linted and its upload client tested against a real FormRec.
- Fixed: the Library's Zoom meetings filter follows meetings imported while the Library is open; the meetings auto-joiner keeps its list per workspace.
- New dependency: @node-saml/node-saml 5.2.0 (MIT) with the packages it brings in (NOTICE.md).

## v0.5.0 · 2026-11-10

- The Loom parity table has no Partial or Missing row left: of 289 rows (264 Loom features and 25 Form family gaps), 266 work the way Loom's do, 15 reach Loom's outcome another way or need real hardware or a vendor's approval to prove (each row says which), and 8 do not apply. An independent audit, by agents that had not built the features, read every row against the code and ran its tests; `docs/LOOM_PARITY.md` and `docs/parity/` are remade from it.
- Public links: `formrec relay`, a share server you deploy (Cloud Run, a VPS, Docker): installs enroll with a one-time code and push only what a share page reads, signed with Ed25519; media can be sealed at rest; views, comments and replies sync home. Or a tunnel with no server (Cloudflare quick or named, Tailscale Funnel, ngrok) to a share-only server on 127.0.0.1:8776. The share dialog shows the public link first.
- Viewers and accounts: sign-in by an emailed link or any OpenID Connect provider, Loom's privacy levels (Public, Open to workspace, Restricted, Password), owner, admin, creator and viewer roles with seats, invitations and hand-over when someone leaves, workspaces with a switcher, single sign-on per verified domain and SCIM 2.0 on the relay, and team spaces shared through the relay or a synced folder, with conflicted copies instead of lost edits.
- Mail from your own SMTP, Gmail or Microsoft 365 account, for invitations, sign-in links, notifications and digests.
- Twelve integration apps, each with its server half and the other product's half in `apps/`: Slack (unfurls that play, /formrec, App Home, one message per view), Google Workspace, Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, Notion and Figma. Zoom cloud recordings come in by hand or as they appear, with their transcript and chat.
- Share pages: quality from 360p to 4K (renditions made by the one exporter), per-video settings owned by the workspace, the AI avatar drawn live over every quality.
- AI and agents: Ask your recordings by words and by meaning with citations, more whisper models and live captions, MCP over Streamable HTTP (`/mcp` in the app, `formrec mcp --http` on 8775), remote agents on the relay with OAuth 2.1; 100 MCP tools.
- Recording: RNNoise noise filtering live and in exports, the desktop's display picker, hidden desktop icons and Do Not Disturb with recovery, a meeting notetaker, an installable phone page with an upload queue, native iOS and Android recorders in `apps/`.
- Beyond Loom: walkthrough freshness (`formrec check`, `formrec rerecord`), analytics export to PostgreSQL, BigQuery and Snowflake, a hosted recorder SDK.
- Fixed: image slides in the Studio's Slides layout now draw (the page's content policy allowed no `blob:` images); the teleprompter scrolls at the default speed; a Zoom transcript is no longer replaced by automatic transcription; Settings, Privacy and security describes the relay, tunnel, mail, apps and SSO instead of saying nothing leaves the computer.
- Ports: 8775 MCP over HTTP, 8776 the tunnel's share server and 8780 the relay, beside 8770 to 8774.

## v0.4.0 · 2026-11-10

- Everything Loom does, on your computer, for any app, website or desktop. The feature list was researched from Loom's own Help Center, loom.com and atlassian.com (264 features) plus 25 Form family gaps; `docs/LOOM_PARITY.md` maps all 289 rows to the code and the tests (234 done, 44 done in a local form and said so, 9 not applicable, 2 partial, 0 missing).
- Record: screen, window, tab, camera and audio layouts, the camera bubble (shapes, sizes, frames, mirror), countdown, pause, Live Rewind, drawing, click ripples, mouse emphasis, spotlight, blur, confetti, a teleprompter, virtual and blurred backgrounds, noise suppression, Bug Report mode, the desktop app's floating controls, tray and global shortcuts, the browser extension, recording from a phone.
- Edit: trim, cut, split, stitch, speed, crop, blur, zoom, text, music, filler-word and silence removal, edit by transcript, thumbnails, chapters, versions, export to MP4, GIF and audio with every effect drawn in.
- Transcripts and AI: local transcripts, captions in many languages, auto titles, summaries, chapters, tasks, messages and documents (SOPs, bug reports, pull request text), AI suggestions you can apply, translation, a labelled avatar.
- Share and engage: share links on a local listener with passwords, expiry, domain lists and one-time codes, embeds, the embed SDK, calls to action, comments with threads and time stamps, reactions, video requests, notifications and digests, view insights and engagement.
- Library and workspace: folders, spaces, search, tags, Trash, duplicate, import, documents and deep links, people and roles, sharing policy, branding, an activity log, retention, and integrations (rich links, webhooks, calendar, FormCut and FormWav hand-offs).
- Agents: 84 MCP tools across the features, `formrec agents install|status|sync` for Claude Code, Codex, Cursor, Claude Desktop and VS Code like the rest of the form family, the formrec-harness and formrec-skillset skills, and the Claude Code plugin.
- Seventeen feature modules on one contract (`src/features/types.ts`, `web/src/features/registry.ts`), each shared thing with one owner. Ports: 8770 command line, 8771 guests, 8772 desktop, 8773 share, 8774 recorder SDK.

## v0.3.0 · 2026-11-10

- The family shell, finished: a title bar with the FormRec, File, View and Help menus and Home, theme and Settings buttons; a sidebar on every view like form.ext's and FormPortal's (Home, Library with its count, Studio; Record; Learn with the demos; Settings and About); a status bar. Home has a greeting, the Start hero with the official mark, the demos, recent recordings and a Settings menu.
- Settings, after FormVis's Preferences: Appearance (System, Dark, Light, applied before the first paint, so it never flashes), Recording (the default mode), Guests, Library (the data folder), Agents (the lines to connect Claude Code and other clients) and About. Ctrl+, or Cmd+, opens it.
- The Studio, Library, Player and guest page in the family look: a 16:9 stage and a record bar with a timer, guest tiles, a microphone meter, library cards with thumbnails, a player with a chapters panel and its code anchors, and a guest page made for a phone. Nothing moves when a camera starts or a guest joins (measured 0).
- The official FormRec icons: the in-app mark with its drop shadow (dark and light) in the window, the tiles for the desktop app and the README.
- A desktop app for macOS, Windows and Linux: a Tauri 2 window around `formrec serve --desktop` with a bundled Node 22, no white flash, a native menu, one instance. `setup/build_release` builds, signs, notarizes and staples it for FormCompiler, which now lists FormRec (`apps/formrec.json`); FormPortal lists it as in development.
- Agents: `formrec_demos` lists the demos with player links, the `formrec-harness` and `formrec-skillset` skills, the checkout's MCP configs for Claude Code, Codex and Cursor, and `npm run agents` (install, status, sync with a check in CI).
- Both demos remade with this interface.

## v0.2.0 · 2026-11-10

- The family shell: the Form family's tokens (dark by default, light with the system), a title bar with the FormRec mark, File and Help menus and the Home, Library and Studio tabs, and a status bar with the version. The shell is in `index.html` from the first frame, so nothing moves when a view fills in.
- Home: start a screen, camera or audio-only recording (the studio opens with that mode chosen), open a demo, or pick up one of the six latest recordings. The library moves to `#/library`.
- Two demos open inside the app, from Home and from Help > Demo: a tour of FormRec made by an agent with no person, and a studio take with a guest on the same network. Each is a finished recording under `demos/<id>/`, served read only from a fixed list of demos and files and opened in the player under a Demo bar; it never enters the library. `scripts/make-demos.mjs` remakes both.
- `GET /api/info` reports the version.
- The README in the family layout, with the FormRec icon (`assets/app-icon/`) and screenshots.
- NOTICE.md, this changelog, HASHOUT logs for the client and the server, and a test that every version site agrees.

## v0.1.0 · 2026-11-09

- FormRec (renamed from froom): the studio with a track per source, guests on the local network, Open in FormCut, walkthroughs made by an agent over MCP with chapters linked to the UI and the code.
