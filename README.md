<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/app-icon/formrec-icon-light-256.png">
    <img src="assets/app-icon/formrec-icon-dark-256.png" width="128" height="128" alt="FormRec icon">
  </picture>
</p>

<h1 align="center">FormRec</h1>

<p align="center">
  <b>Record any app, website or desktop, like Loom; walkthroughs, podcasts and messages, by a person or by an agent.</b><br>
  Every camera, screen and microphone on its own track, guests on the same Wi-Fi who record themselves,<br>
  agent walkthroughs of any website over MCP, and hand-offs to the Form family's editors. Local, no account elsewhere.
</p>

<p align="center">
  <img alt="version v0.4.0" src="https://img.shields.io/badge/version-v0.4.0-eef0f4?style=flat-square">
  <img alt="Node 22+" src="https://img.shields.io/badge/Node-22%2B-5fa04e?style=flat-square&logo=node.js&logoColor=white">
  <img alt="TypeScript, no framework" src="https://img.shields.io/badge/TypeScript-no%20framework-3178c6?style=flat-square">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-formrec__*-8b5cf6?style=flat-square">
  <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-3a3a3a?style=flat-square">
  <img alt="Status: early" src="https://img.shields.io/badge/status-early-d69e2e?style=flat-square">
</p>

<p align="center">
  <a href="#demos">Demos</a> · <a href="#desktop-app">Desktop app</a> · <a href="#use-it">Run it from source</a> · <a href="#mcp">MCP</a> · <a href="#develop">Develop</a>
</p>

<br>

<p align="center">
  <img src="docs/images/formrec-home.png" alt="FormRec's Home: start a screen, camera or audio recording, the two demos with their posters, and the recent recordings" width="100%"><br>
  <sub>Home: start a recording, open a demo, or pick up a recent recording. The sidebar and the Settings menu are on every view.</sub>
</p>

<br>

<table>
  <tr>
    <td width="25%" valign="top"><h3>A track per source</h3>Screen, cameras and microphones each record to their own track, uploaded in two-second chunks as they go.</td>
    <td width="25%" valign="top"><h3>Guests on this network</h3>A phone or laptop on the same Wi-Fi joins with a six-digit code and records itself at full quality.</td>
    <td width="25%" valign="top"><h3>Linked to the code</h3>Every chapter can carry the route it shows and the code behind it, checked for staleness.</td>
    <td width="25%" valign="top"><h3>Made by an agent</h3>Over MCP an agent writes a walkthrough and FormRec records it headless, with no person.</td>
  </tr>
</table>

<br>

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/formrec-tour.png" alt="The player on the self tour: the video with captions, and the chapters beside it with the code each one shows" width="100%">
      <br><sub>An agent-made walkthrough: chapters with their routes and code.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/formrec-studio-guest.png" alt="The player on a studio take: the host's camera as the main picture, the guest's camera as a tile, and the chapters" width="100%">
      <br><sub>A studio take: the host and a guest, every camera and microphone its own track.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/formrec-studio.png" alt="The Studio: the 16:9 stage, the record bar with Get ready, Record, Pause, Stop and the timer, the guest strip, and the Source, Guests and Tracks panels" width="100%">
      <br><sub>The Studio: the stage, the record bar, guests and a track per source.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/formrec-settings.png" alt="Settings: Appearance, Recording, Guests, Library, Agents and About" width="100%">
      <br><sub>Settings: theme, recording defaults, guests, the library folder, connecting an agent.</sub>
    </td>
  </tr>
</table>

FormRec records anything on your screen and finishes it itself; FormCut and FormWav are there when you want the family's full editors.

- **Studio.** Screen, camera and microphone, camera and microphone, or audio only. Every source is its own track, uploaded in two-second chunks while it records, so a closed tab loses at most one chunk. Pause and resume. Marks become chapters.
- **Guests on this network.** Turn on guests and a phone or computer on the same Wi-Fi opens the link, enters a six-digit code and joins the call. Each guest records their own camera and microphone at full quality and sends it as it goes; the call is only for talking (each guest hears everyone but themselves). Nothing leaves the network: HTTPS with a certificate this computer makes, no tunnel, no outside server.
- **Open in FormCut.** One button places every track on its own FormCut timeline track at the right offset.
- **Settings.** System, dark or light theme (applied before the window draws), the default recording mode, how guests join, the library folder, and the lines that connect Claude Code, Codex or Cursor. Open it from the gear, the sidebar, Home's Settings menu or Ctrl+, (Cmd+, on a Mac).

- **Walkthroughs.** Record in the studio and press M at each step. Each mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`).
- **Made by an agent, no person.** An agent looks at any website or web app (a public site, a product someone else built, a staging or dev server), writes a walkthrough (JSON), and FormRec plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. It runs over MCP.
- **Linked to code, when there is code.** Optional: when formrec has the codebase, every chapter carries its code anchors resolved at the checked-out commit: path, line range, a snippet, a forge link and an editor link. Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a walkthrough that went stale is visible.

### Everything Loom does, on your computer

FormRec 0.4.0 covers every feature in Loom's Help Center, loom.com and Atlassian's Loom pages: 289 rows (264 Loom features and the 25 Form family gaps), each checked against the code and a test. [`docs/LOOM_PARITY.md`](docs/LOOM_PARITY.md) is the row-by-row table with sources; Loom's cloud parts are done the local way (a link on this network or a page you host instead of Loom's servers, a library profile instead of a workspace).

- **Record.** Seven layouts (screen and camera, screen, camera, audio, meeting, slides, canvas), the whole screen, a window, a tab or part of the screen, up to 4K, a countdown, pause, restart, cancel, Live Rewind, screenshots, speaker notes and a teleprompter, crash recovery. The camera bubble in four shapes and five sizes anywhere on the picture, with frames, filters, touch-up, auto lighting, background blur or a picture, mirror and noise suppression. Drawing, click highlights, confetti and blurred areas while recording. In the desktop app the bubble, the controls and the drawing float over every app, with a tray Quick Record and global shortcuts; a browser extension records a tab with a Bug report mode (console and failed requests); a phone records in its browser on the same Wi-Fi.
- **Edit.** Trim, split, stitch and add clips, edit by deleting words in the transcript, remove filler words and silences, noise reduction, music, a frame, overlays (text, arrows, boxes, blur, zoom), a synthesised voice to fix a line, versions and revert, custom and automatic thumbnails, GIF previews. One exporter: MP4, WebM, GIF, M4A and WAV with burnt-in captions, the bubble and the drawings; hand-offs to FormCut, FormEncoder and FormWav.
- **Transcripts and AI.** Local transcription with whisper.cpp (about 80 languages), editable, searchable, SRT/VTT/TXT, styled and translated captions. Titles, summaries, chapters, tasks, messages for Slack, Teams, email and Jira, SOPs, guides, bug reports and pages, meeting notes, a prompt for Claude Code, Codex or Cursor from any recording, and Ask your recordings with timestamped citations: through your Anthropic key, your own agent over MCP, or local rules that always work.
- **Share.** A link on this network (HTTPS, unguessable) or a page you host anywhere (encrypted with a password), with privacy by link, password or people, expiry, an email gate, downloads, branding, recommended speed, embeds and oEmbed, GIFs for email, a viewer page with speed, captions, transcript, chapters, theatre, picture in picture and keyboard shortcuts.
- **Engage.** Timestamped comments with threads, mentions and resolving, reactions, recorded replies, tasks, call-to-action buttons, video requests, viewer insights (views, completion, heatmap, CSV), notifications and a daily digest.
- **Library and workspace.** Folders, spaces, tags, playlists, search across transcripts and comments, five sorts, archive, a Trash you can restore from, bulk actions, imports of MP4, MOV, WebM, M4V, WMV and AVI, bulk export, `.frec` packages with Open and Open Recent, library profiles, people and groups, policies, retention, branding, an activity log and insights.
- **Integrations.** Slack and Teams, Jira, Linear and GitHub issues, Notion and Confluence pages, signed webhooks (Zapier, Make, n8n), calendar meetings, a recorder SDK and an embed SDK for your own pages, and the documented local API ([`docs/api.md`](docs/api.md)).

## Demos

Two demos ship inside FormRec, each a finished recording made by FormRec itself. Open them from Home (Demos) or Help > Demo. A demo opens in the player under a Demo bar with a way back to Home; it is never added to your library and cannot be deleted or sent to FormCut from there.

| Demo | What it shows |
|---|---|
| [A tour of FormRec](demos/self-tour/README.md) | A walkthrough an agent made with no person: Home, the library, the studio and the player, each chapter linked to the code that draws it. |
| [A studio take with a guest](demos/studio-guest/README.md) | A host and a guest on the same network, every camera and microphone on its own track at its offset. |

`npm run build && node scripts/make-demos.mjs` remakes both from nothing (generated pictures and voices, a real take in two browsers, the self tour recorded headless); see each demo's CREDITS.md.

## Desktop app

FormRec is a desktop app for macOS (Apple silicon and Intel), Windows and Linux, built, signed and released by the family's FormCompiler and installed from FormPortal. The app is a Tauri 2 window around the same server the command line runs: it starts `formrec serve --desktop` with a bundled Node 22 runtime, on 127.0.0.1 only, and shows the window once the page is ready, so there is no white flash. The menus match the window's File and Help menus. Guests still join over HTTPS on this network while guests are on.

Walkthroughs an agent records headless need Playwright's Chromium, which is not bundled: Help > Install the Recorder Browser downloads it once. The studio does not need it.

To build it yourself: `setup/build_release --target <triple>` (`aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-pc-windows-msvc` or `x86_64-unknown-linux-gnu`) writes `release-dist/formrec-<version>-<platform>.zip`, and on Windows the `-setup.exe` too. With `APPLE_SIGNING_IDENTITY` set it signs with the hardened runtime, notarizes and staples; without it the app is signed ad hoc.

## Use it

```sh
npm ci && npx playwright install chromium && npm run build
node dist/src/cli.js serve --codebase /path/to/repo --repo-url https://github.com/org/repo --open
```

The page opens at `http://127.0.0.1:8770/?token=...`. Library, Record and the player are there.

Make one without a person:

```sh
node dist/src/cli.js validate examples/formrec-self-tour.json
node dist/src/cli.js record examples/formrec-self-tour.json --base-url "$(node dist/src/cli.js url)"
```

That example tours formrec's own UI with anchors into this repo (run `serve` first).

## MCP

Connect an agent in one of three ways:

- **In the app:** Settings, Agents. Claude Code, Codex, Cursor, Claude Desktop and VS Code each have the exact text to paste, a Copy button, Connect (writes it for you, with a backup) and whether it is connected.
- **From a terminal:** `formrec agents install` (from a checkout, `npm run agents -- install`) connects Claude Code, Codex and Cursor for your account; name `desktop` or `vscode` to add those, `--dry-run` to see what it would change. `formrec agents status` says what is connected. It registers the installed app's `formrec-desktop mcp` when the app is on this computer (it brings its own Node), else this Node by its absolute path.
- **As a Claude Code plugin:** `.claude-plugin/` carries the server and both skills (`/plugin marketplace add nodemode-dev/formREC`, then `/plugin install formrec@formrec`; it runs the checkout's build).

By hand, any MCP client:

```json
{ "mcpServers": { "formrec": { "command": "/Applications/FormRec.app/Contents/MacOS/formrec-desktop", "args": ["mcp"] } } }
```

or `"command": "/abs/path/to/node", "args": ["/path/to/formrec/dist/src/cli.js", "mcp"]`. Add `"--codebase", "/path/to/your/repo"` only if chapters should link to code: recording a website needs none. Code anchors are read only inside the codebases formrec was given (`--codebase`, `FORMREC_CODEBASES`, else the folder it started in, unless that is your home folder or `/`); a walkthrough naming any other root is refused, and secret-looking files (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) are never shown.

Core tools, each with a title, annotations (read only, destructive, open world) and structured output:

| Tool | What it does |
|---|---|
| `formrec_guide` | the walkthrough format, a website example and an app example; read it first |
| `formrec_validate` | checks the steps (and code anchors, if any) without recording |
| `formrec_record` | records any http(s) site headless; progress per step, cancellable, `maxMinutes`, `baseUrl`, `headed` |
| `formrec_list` | recordings newest first, with `query`, `source` and `limit` |
| `formrec_get` | one recording: chapters with timestamps, captions, tracks, anchors, files and the player link |
| `formrec_rename` | a new title or summary |
| `formrec_delete` | removes a recording for good (destructive; `confirm` repeats the id) |
| `formrec_open_in_formcut` | hands a recording to FormCut as a new project |
| `formrec_demos` | the demos that ship with FormRec, with a player link for each |

The feature modules add their own tools (editing, transcripts, sharing, comments, folders and more), listed from the live server in `.claude/skills/formrec-harness/references/feature-tools.md`. Two skills ship in `.claude/skills/` (mirrored in `.agents/skills/`, each with `EVALS.json`): `formrec-harness` for using FormRec through its tools and `formrec-skillset` for changing FormRec's code. This checkout carries `.mcp.json`, `.codex/config.toml`, `.cursor/mcp.json` and `.cursor/rules/formrec.mdc`.

## What it writes

`~/formrec/recordings/<id>/` (or `FORMREC_DATA`, folders 0700, files 0600): `recording.json`, one `track-<id>.webm` per source (studio) or `video.webm` (walkthroughs), `captions.vtt`, `chapters.vtt`, `session.json` while recording and, for agent-made recordings, `walkthrough.json`; feature modules add their own files beside them. The video and the tracks are plain WebM: export or share them from FormRec, or open them in FormCut.

## Settings

| Variable | Default | |
|---|---|---|
| `FORMREC_DATA` | `~/formrec` | library and token |
| `FORMREC_PORT` | `8770` | loopback only |
| `FORMREC_TOKEN` | made once in `<data>/token` (0600) | the API's session token |
| `FORMREC_FFMPEG` | `ffmpeg` on the PATH | used, when present, to give each track a seek index (stream copy, no re-encode) |
| `FORMCUT_ENGINE` | engine.json in FormCut's data folder | the FormCut to hand recordings to |
| `--guest-port` | `8771` | the guest listener, HTTPS on every interface, only while guests are on |
| `FORMREC_CODEBASES` | `--codebase`, else the current folder (none when that is your home folder or `/`) | folders code anchors may be read from (path-list) |

## Develop

`npm run check` type-checks the server and the client; `npm test` runs the suite (unit, server, MCP and real headless recordings); `npm run coverage` adds coverage; `npm run agents:check` checks the skills' tool references against the server and the skills, EVALS.json and plugin against the family's limits. The desktop shell is in `src-tauri/` (`cargo check` there). See `CLAUDE.md` for the rules and `docs/DESIGN.md` for where formrec is going.

## Licence

Apache-2.0, the family default, pending the owner's decision.
