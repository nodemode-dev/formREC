<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/app-icon/formrec-icon-light-256.png">
    <img src="assets/app-icon/formrec-icon-dark-256.png" width="128" height="128" alt="FormRec icon">
  </picture>
</p>

<h1 align="center">FormRec</h1>

<p align="center">
  <b>Recording studio; walkthroughs, podcasts and corporate messages, by a person or by an agent.</b><br>
  Every camera, screen and microphone on its own track, guests on the same Wi-Fi who record themselves,<br>
  walkthroughs linked to the UI and the code, and one button to edit in FormCut. Local, no account elsewhere.
</p>

<p align="center">
  <img alt="version v0.2.0" src="https://img.shields.io/badge/version-v0.2.0-eef0f4?style=flat-square">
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

FormRec records; FormCut edits.

- **Studio.** Screen, camera and microphone, camera and microphone, or audio only. Every source is its own track, uploaded in two-second chunks while it records, so a closed tab loses at most one chunk. Pause and resume. Marks become chapters.
- **Guests on this network.** Turn on guests and a phone or computer on the same Wi-Fi opens the link, enters a six-digit code and joins the call. Each guest records their own camera and microphone at full quality and sends it as it goes; the call is only for talking (each guest hears everyone but themselves). Nothing leaves the network: HTTPS with a certificate this computer makes, no tunnel, no outside server.
- **Open in FormCut.** One button places every track on its own FormCut timeline track at the right offset.
- **Settings.** System, dark or light theme (applied before the window draws), the default recording mode, how guests join, the library folder, and the lines that connect Claude Code, Codex or Cursor. Open it from the gear, the sidebar, Home's Settings menu or Ctrl+, (Cmd+, on a Mac).

- **Walkthroughs.** Record in the studio and press M at each step. Each mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`).
- **Made by an agent, no person.** An agent reads the code and the UI, writes a walkthrough (JSON), and formrec plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. It runs over MCP.
- **Linked to code.** When formrec has the codebase, every chapter carries its code anchors resolved at the checked-out commit: path, line range, a snippet, a forge link and an editor link. Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a walkthrough that went stale is visible.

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

```json
{ "mcpServers": { "formrec": { "command": "node", "args": ["/path/to/formrec/dist/src/cli.js", "mcp", "--codebase", "/path/to/your/repo"] } } }
```

Code anchors are read only inside the codebases formrec was given (`--codebase`, `FORMREC_CODEBASES`, else the folder it started in, unless that is your home folder or `/`); a walkthrough naming any other root is refused, and secret-looking files (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) are never shown.

Tools: `formrec_guide` (the walkthrough format; read it first), `formrec_validate` (checks steps and resolves code anchors without recording), `formrec_record` (records; `headed` shows the browser, `baseUrl` points at a dev server), `formrec_list`, `formrec_get` (chapters with timestamps, captions, UI anchors and resolved code), `formrec_demos` (the demos that ship with FormRec, with a player link for each).

`npm run agents -- install` connects Claude Code, Codex and Cursor for your account (`--dry-run` shows what it would change, `desktop` adds Claude Desktop), and `npm run agents -- status` says what is connected. This checkout already carries `.mcp.json`, `.codex/config.toml` and `.cursor/mcp.json`. Two skills ship in `.claude/skills/` (mirrored in `.agents/skills/`): `formrec-harness` for using FormRec through its tools and `formrec-skillset` for changing FormRec's code.

## What it writes

`~/formrec/recordings/<id>/` (or `FORMREC_DATA`, folders 0700, files 0600): `recording.json`, one `track-<id>.webm` per source (studio) or `video.webm` (walkthroughs), `captions.vtt`, `chapters.vtt`, `session.json` while recording and, for agent-made recordings, `walkthrough.json`. The video and the tracks open in formcut for editing.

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

`npm run check` type-checks the server and the client; `npm test` runs the suite (unit, server, MCP and real headless recordings); `npm run coverage` adds coverage; `npm run agents:check` checks the skills' tool reference against the server. The desktop shell is in `src-tauri/` (`cargo check` there). See `CLAUDE.md` for the rules and `docs/DESIGN.md` for where formrec is going.

## Licence

Apache-2.0, the family default, pending the owner's decision.
