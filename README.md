<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/app-icon/formrec-icon-light-256.png">
    <img src="assets/app-icon/formrec-icon-dark-256.png" width="128" height="128" alt="FormREC icon">
  </picture>
</p>

<h1 align="center">FormREC</h1>

<p align="center">
  <b>Record any app, website or desktop, like Loom; walkthroughs, podcasts and messages, by a person or by an agent.</b><br>
  Every camera, screen and microphone on its own track, guests on the same Wi-Fi who record themselves,<br>
  agent walkthroughs of any website over MCP, and hand-offs to the Form family's editors. Local first, no account elsewhere:<br>
  share links reach the internet through a relay you run or a tunnel, and twelve apps open your recordings where you work.
</p>

<p align="center">
  <img alt="Status: Live - v0.16.2" src="https://img.shields.io/badge/status-Live%20--%20v0.16.2-2ea043?style=flat-square">
  <img alt="version v0.16.2" src="https://img.shields.io/badge/version-v0.16.2-eef0f4?style=flat-square">
  <img alt="Node 22+" src="https://img.shields.io/badge/Node-22%2B-5fa04e?style=flat-square&logo=node.js&logoColor=white">
  <img alt="TypeScript, no framework" src="https://img.shields.io/badge/TypeScript-no%20framework-3178c6?style=flat-square">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-formrec__*-8b5cf6?style=flat-square">
  <img alt="macOS, Windows, Linux" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-native-2f7bf5?style=flat-square">
  <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-3a3a3a?style=flat-square">
</p>

<p align="center">
  <a href="#features">Features</a> · <a href="#download">Download</a> · <a href="#demos">Demos</a> · <a href="#run-it-from-source">Run it from source</a> · <a href="#built-for-agents">Agents</a> · <a href="#public-links">Public links</a> · <a href="#develop">Develop</a>
</p>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/screens/walkthrough-light.webp">
    <img src="assets/screens/walkthrough.webp" alt="The FormVis walkthrough demo open in FormREC's player at 0:29 of 5:13, under the Demo bar: FormVis relighting a rainy street with the caption Pick a Look like Candlelight, and a warm glow wraps the sign, the FormVis bubble over the picture, the control bar with its chapter marks, the Tracks list below, and the Chapters panel on the right with Relight a street marked current among 10 chapters" width="100%">
  </picture><br>
  <sub>The player: the FormVis walkthrough demo with its captions, its bubble, a chapter per section and a track per source.</sub>
</p>

<br>

<table>
  <tr>
    <td width="25%" valign="top"><h3>A track per source</h3>Screen, cameras and microphones each record to their own track, uploaded in two-second chunks as they go.</td>
    <td width="25%" valign="top"><h3>Guests on this network</h3>A phone or laptop on the same Wi-Fi joins with a six-digit code and records itself at full quality.</td>
    <td width="25%" valign="top"><h3>Linked to the code</h3>Every chapter can carry the route it shows and the code behind it, checked for staleness.</td>
    <td width="25%" valign="top"><h3>Made by an agent</h3>Over MCP an agent writes a walkthrough and FormREC records it headless, with no person.</td>
  </tr>
</table>

<br>

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="assets/screens/transcript-light.webp">
        <img src="assets/screens/transcript.webp" alt="The same demo at 2:51, FormVis's Liquify dialog over a picture of paper lanterns, and the Transcript tab on the right: a search box, the Captions switch, the caption style and language pickers, 636 words, and the narration line by line with the time each line starts" width="100%">
      </picture>
      <br><sub>The transcript: every line at its moment, searchable, with captions styled and translated from the same tab.</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="assets/screens/share-light.webp">
        <img src="assets/screens/share.webp" alt="The public share page for the FormVis walkthrough, a page of its own with no app menu bar: the title, the sender's message, Watch later and Download, the video at 1:17 with the caption The chain is gone, and the fill sits on its own separate layer, and the chapter list beside it with Generative fill highlighted" width="100%">
      </picture>
      <br><sub>The share page: the same player, captions and chapters for anyone with the link, from this network, a relay or a tunnel.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="assets/screens/library-light.webp">
        <img src="assets/screens/library.webp" alt="FormREC's Library with the FormVis walkthrough on this computer: its card with the poster, 5:13, 10 chapters and 3 tracks, beside the Videos, History, Archive and Trash lists and the folders, spaces, playlists and tags, under Upload videos, Import a folder and Export" width="100%">
      </picture>
      <br><sub>The Library: folders, spaces, playlists and tags, and a card for every recording.</sub>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="assets/screens/home-light.webp">
        <img src="assets/screens/home.webp" alt="FormREC's Home at its Demos: cards for the FormVis and FormPortal walkthroughs, the tour of FormREC, a studio take with a guest and a podcast episode with two speakers, each with a picture and a line, above Recent recordings" width="100%">
      </picture>
      <br><sub>Home: the demos that ship with FormREC, the FormVis walkthrough first, and your recent recordings under them.</sub>
    </td>
  </tr>
</table>

FormREC records anything on your screen and finishes it itself; FormCut and FormWav are there when you want the family's full editors.

- **Studio.** Screen, camera and microphone, camera and microphone, or audio only. Every source is its own track, uploaded in two-second chunks while it records, so a closed tab loses at most one chunk. Pause and resume. Marks become chapters. A dBFS level meter is always on screen (target band, peak hold, a clip light and count, plain hints), with a level check before the take and the clips listed after it. The Voice master preset turns off every browser process on the microphone and writes a lossless 48 kHz 24-bit WAV beside the Opus track, with room tone first; script mode shows a script one paragraph at a time and Space drops a chapter for each. Export with sound joins the camera or the screen with the microphone in one MP4.
- **Guests on this network.** Turn on guests and a phone or computer on the same Wi-Fi opens the link, enters a six-digit code and joins the call. Each guest records their own camera and microphone at full quality and sends it as it goes; the call is only for talking (each guest hears everyone but themselves). Nothing leaves the network: HTTPS with a certificate this computer makes, no tunnel, no outside server.
- **Open in FormCut.** One button places every track on its own FormCut timeline track at the right offset.
- **Settings.** System, dark or light theme (applied before the window draws), the default recording mode, how guests join, the library folder, and the lines that connect Claude Code, Codex or Cursor. Open it from the gear, the sidebar, Home's Preferences menu or Ctrl+, (Cmd+, on a Mac).
- **Menu bar (from 0.10.0).** The window has the Form family's menu bar: the FormREC, File, View and Help menus open just under the bar, never over it, and a menu longer than the room scrolls, with a small hint at its foot while there is more below. From 0.15.0 the bar also has Edit and Window. On Linux and Windows the desktop app draws its own titlebar: the app mark and the menus, the title in the middle, and minimise, maximise or restore and close at the right; drag it by its empty space, double-click it to maximise, and resize the window from any edge. On Linux, Preferences, Appearance, Titlebar can use the desktop's titlebar instead, with the menus in a row of their own under it. On macOS the menus are only in the system menu bar, built from the same list, and the window keeps its traffic lights; the window never draws a menu bar there.
- **Home (from 0.10.0).** Home has four actions: New recording, New walkthrough (connect an agent over MCP, which records the steps), Go live (the Studio's Live panel) and Open library, and under them your recent recordings and the demos. Press Cmd+Shift+1 (Ctrl+Shift+1 elsewhere) from any view.
- **Preferences (from 0.10.0).** Every setting is in one Preferences window (Ctrl+, or Cmd+,; also FormREC, Preferences, and Home's Preferences menu), with a list of sections from Appearance, General, Guests, Library and Agents through Studio, Effects, Transcripts, Sharing, Relay, Integrations and Redaction to About. Appearance has the theme, an accent colour and (from 0.15.0) Titlebar. What each setting stores has not changed, and "Settings, X" in this README means the X section.
- **Agent dock (from 0.10.0).** View, Agent Dock (Cmd+J, or Ctrl+J) opens a dock at the foot of the window with terminal tabs for a shell, Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode and Ollama (found on this computer, or by a server answering at the Ollama provider's address in Settings, AI), says whether each program is installed, and has Ask your recordings as its Chat tab. Preferences, Appearance shows or hides it. Terminals need the terminal add-on that ships with the app; where it cannot load, the dock says so and the rest of it still works.
- **Walkthroughs.** Record in the studio and press M at each step. Each mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`).
- **Made by an agent, no person.** An agent looks at any website or web app (a public site, a product someone else built, a staging or dev server), writes a walkthrough (JSON), and FormREC plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. It runs over MCP.
- **Linked to code, when there is code.** Optional: when FormREC has the codebase, every chapter carries its code anchors resolved at the checked-out commit: path, line range, a snippet, a forge link and an editor link. Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a walkthrough that went stale is visible.

### Everything Loom does, on your computer

FormREC 0.9.0 covers every feature in Loom's Help Center, loom.com and Atlassian's Loom pages: 289 rows (264 Loom features and the 25 Form family gaps), each checked against the code and a test by the people who built it and again by an independent audit. 269 rows work the way Loom's do, 12 reach Loom's outcome another way or need hardware or a vendor's approval this project cannot test with (each says which), 8 do not apply to an app on your computer, and none is partial or missing. [`docs/LOOM_PARITY.md`](docs/LOOM_PARITY.md) is the row-by-row table with sources, and [`docs/parity/`](docs/parity) maps each feature's rows to its code and tests. Loom's cloud parts run on servers you choose: a relay you deploy, a tunnel, or this network.

- **Record.** Seven layouts (screen and camera, screen, camera, audio, meeting, slides, canvas), the whole screen, a window, a tab or part of the screen, up to 4K, a countdown, pause, restart, cancel, Live Rewind, screenshots, speaker notes and a teleprompter, image slides that become chapters as you step through them, crash recovery. The camera bubble in five shapes (circle, rounded, square, portrait and landscape) and five sizes anywhere on the picture, with frames drawn into exports too, filters, touch-up, auto lighting, background blur or a picture, mirror and noise suppression. Drawing, click highlights, confetti and blurred areas while recording. In the desktop app the bubble, the controls and the drawing float over every app, with a tray Quick Record and global shortcuts; a browser extension records a tab with a Bug report mode (console and failed requests); a phone records in its browser on the same Wi-Fi.
- **Edit.** Trim, split, stitch and add clips, edit by deleting words in the transcript, remove filler words and silences, noise reduction, music, a frame, overlays (text, arrows, boxes, blur, zoom), a synthesised voice to fix a line, versions and revert, custom and automatic thumbnails, GIF previews. One exporter: MP4, WebM, GIF, M4A and WAV with burnt-in captions, the bubble and the drawings; hand-offs to FormCut, FormEncoder and FormWav.
- **Transcripts and AI.** Local transcription with whisper.cpp (about 80 languages), editable, searchable, SRT/VTT/TXT, styled and translated captions. Titles, summaries, chapters, tasks, messages for Slack, Teams, email and Jira, SOPs, guides, bug reports and pages (and since 0.9.0 a picture guide of every step, with the box drawn on its picture, as a web page, Markdown with images, a PDF, or a page in form.md or Confluence), meeting notes, a prompt for Claude Code, Codex or Cursor from any recording, and Ask your recordings with timestamped citations: through your Anthropic key, your own agent over MCP, or local rules that always work.
- **Share.** A public link through your relay or a tunnel, a link on this network (HTTPS, unguessable) or a page you host anywhere (encrypted with a password), with privacy by link, password, people or your company's domain, viewers who sign in with a magic link or your identity provider, expiry, an email gate, downloads, branding, recommended speed, quality from 360p to 4K, embeds and oEmbed, GIFs for email, a viewer page with speed, captions, transcript, chapters, theatre, picture in picture and keyboard shortcuts. Invitations, notifications and digests go out through your own SMTP, Gmail or Microsoft 365 account.
- **Engage.** Timestamped comments with threads, mentions and resolving, reactions, recorded replies, tasks, call-to-action buttons, video requests, viewer insights (views, completion, heatmap, CSV), notifications and a daily digest.
- **Library and workspace.** Folders, spaces, tags, playlists, search across transcripts and comments, five sorts, archive, a Trash you can restore from, bulk actions, imports of MP4, MOV, WebM, M4V, WMV and AVI and of your Zoom cloud recordings (by hand or as they appear, with their transcript and chat), bulk export, `.frec` packages with Open and Open Recent, workspaces you switch between live in the same window, people and groups, policies, retention, branding, an activity log and insights.
- **Accounts and teams.** Owner, admin, creator and viewer roles with seats, invitations and hand-over when someone leaves; single sign-on with SAML 2.0 (from FormREC or from the identity provider's app tile, with single logout) or OpenID Connect (Okta, Microsoft Entra, Google Workspace or any other identity provider) and SCIM 2.0 provisioning on the relay; team spaces that several FormREC installs share through one relay, with conflicted copies instead of lost edits.
- **Integrations.** Twelve apps that open and post your recordings where you work: Slack, Google (Gmail, Docs, Slides, Calendar), Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md (the Form family's workspace, in Notion's place: a recording becomes a form.md page with its link, summary, chapters and transcript) and Figma, plus Teams messages, Confluence pages, signed webhooks (Zapier, Make, n8n), calendar meetings and a meeting notetaker, a recorder SDK and an embed SDK for your own pages, analytics export, and the documented local API ([`docs/api.md`](docs/api.md)). A form.md page can carry the video itself, so it plays in the page.

### Beyond Loom

What FormREC does that Loom's own pages do not offer, each checked against Loom's documentation in [`docs/beyond-loom.md`](docs/beyond-loom.md):

<img src="docs/images/formrec-interactive.png" alt="The self tour as an interactive demo in the app: the step's picture with a hotspot on the Studio item, its words under it, Back, the progress line, 3 of 8 and Next, and beside it the steps with their words, Hide and Remove hotspot" width="100%">

- **Interactive demos.** A walkthrough becomes a click-through demo: a picture per step, a hotspot on what the step clicked, its words as a callout, Back and Next, and an end card with your call to action. Edit it in the app, share it at `/i/` behind the same privacy as the video, embed it, or export a zip that works offline. Since 0.9.0 a recording a person made (the studio, the browser extension) becomes a demo too, with hotspots from the clicks it recorded; the owner sees where viewers stop and what moved them on; and a viewer can read it in any language the transcript has a translation for.
- **Automatic zoom.** Zoom suggestions from where the action is: a walkthrough's clicks and typing, and the clicks the studio or the browser extension recorded. Preview them, apply them, and exports draw them. Loom lists auto-zoom as coming soon.
- **Automatic redaction.** The walkthrough recorder covers passwords, card fields, one-time codes and anything that looks like a key, token, card number or email before a frame is captured. The Privacy panel finds secrets in the transcript, captions and AI outputs and removes them, and with Tesseract installed it reads the frames and suggests blurs. Since 0.9.0 it also covers chapter titles, a step's words, comments and exported captions, digits said aloud, and a key split over neighbouring text on a page, and the cover on the page has a switch (Settings, `formrec record --no-redact`).
- **Live streaming.** A studio take can go live to YouTube, Twitch, LinkedIn, Facebook or any RTMP or RTMPS server while it records, showing what the player shows; a failing stream never stops the recording. The stream key is never on a command line, so `ps` cannot show it, and a paused take no longer stalls the stream. Since 0.9.0 viewers can also watch the take while it records, at a link on this network or your tunnel with a password or a list of people if you want one (a delay of about 10 seconds; not through the relay).
- **Short clips.** Highlights picked from the transcript, chapters and viewers become 9:16, 1:1 or 16:9 clips of 15 to 60 seconds with word-timed captions, the screen above the camera for vertical ones. Each clip is a recording of its own.
- **Keystrokes on screen.** Shortcuts and named keys over the picture, from walkthroughs and from tab recordings in the extension when you turn it on; never the characters typed, never a secret.
- **Scene chapters.** For recordings with little speech, chapters from where the screen changes, named from the page or the words at the top of the frame.
- **Voice-over.** A natural built-in voice, Kokoro (54 voices, Heart by default), set up once from Settings, Voice and offline after that, as in FormCut and FormMorpheus. Each chapter's text becomes a line at the chapter's time, made, heard and made again one line at a time in the player's Voice-over tab, and mixed into exports and share links with the recording lowered under it.
- **Agents.** 129 MCP tools, among them the window's whole command registry (an agent can do anything you can do in the window, asking you before it deletes, publishes or turns on a camera, microphone or screen), background jobs for long work, object tools that read up to 20 recordings and meetings in one call, and a prompt for an agent sent to Jira as a work item assigned to an agent. Since 0.9.0 you choose what a remote agent reaching this computer through the bridge is offered: everything, no destructive tools or read only, plus tool names to withhold; the bridge never hands out the app's own token.
- **Variants.** A walkthrough that declares `{{variables}}` is recorded once for each row of a JSON or CSV file (`formrec variants`, the Variants panel, an MCP tool): one recording per set of values, each linked to its source, with the same redaction and no variable allowed to carry a secret. It is not Loom's personalised video, whose spoken variables Loom is deprecating; nothing here is spoken.
- **Linux.** On X11 the desktop app records the display you pick directly, with no system picker. 0.9.0 built the Linux app and ran that feed inside it; the same run found that the Linux app's window cannot yet use a microphone or camera, which is open.

<!-- formbench:start -->
## FormBench

<p>
  <a href="https://formai.tools/benchmarks/formrec/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://formai.tools/benchmarks/formrec/score-dark.svg">
      <img src="https://formai.tools/benchmarks/formrec/score.svg" alt="FormREC's current FormBench scores: Parity and Beyond" width="720">
    </picture>
  </a>
</p>

How FormREC compares with what it replaces and with its open rivals, check by check: [formai.tools/benchmarks/formrec](https://formai.tools/benchmarks/formrec/). The picture always shows the newest scores.
<!-- formbench:end -->

## Download

| Platform | Download | Release |
|---|---|---|
| macOS | [Download FormREC for macOS](https://formai.tools/get/formrec/macos) | [FormREC releases on FormCompiler](https://github.com/nodemode-dev/formcompiler/releases?q=formrec-v&expanded=true) |
| Windows | [Download FormREC for Windows](https://formai.tools/get/formrec/windows) | [FormREC releases on FormCompiler](https://github.com/nodemode-dev/formcompiler/releases?q=formrec-v&expanded=true) |
| Linux | [Download FormREC for Linux](https://formai.tools/get/formrec/linux) | [FormREC releases on FormCompiler](https://github.com/nodemode-dev/formcompiler/releases?q=formrec-v&expanded=true) |

All FormREC builds are compiled, signed and released from [FormCompiler](https://github.com/nodemode-dev/formcompiler) and installed from FormPortal; this repo holds the source.

Which file is for my computer? On a release page each file is named `formrec-<version>-<platform>`:

| Your computer | File to download | What it is |
|---|---|---|
| Mac with Apple silicon (M1 or newer) | `formrec-<version>-macos-arm64.zip` | Portable copy. Unzip it and open FormREC; nothing is installed. |
| Mac with an Intel processor | `formrec-<version>-macos-x86_64.zip` | The same for Intel Macs. |
| Windows PC (64-bit Intel or AMD) | `formrec-<version>-windows-x86_64-setup.exe` | Installer. The one most people on Windows want. |
| Windows PC (64-bit Intel or AMD) | `formrec-<version>-windows-x86_64.zip` | Portable copy. Unzip it and run; nothing is installed. |
| Linux PC (64-bit Intel or AMD) | `formrec-<version>-linux-x86_64.zip` | Portable copy. The zip holds the AppImage, which runs on most Linux systems with no install. |

Needs macOS 14 or newer, Windows 10 or newer, or Linux with glibc 2.35 or newer.

FormREC is a desktop app for macOS (Apple silicon and Intel), Windows and Linux. The app is a Tauri 2 window around the same server the command line runs: it starts `formrec serve --desktop` with a bundled Node 22 runtime, on 127.0.0.1 only, and shows the window once the page is ready, so there is no white flash. From 0.10.0 the macOS menu bar is built from the same list as the window's menu bar. Guests still join over HTTPS on this network while guests are on.

Walkthroughs an agent records headless need Playwright's Chromium, which is not bundled: Help > Install the Recorder Browser downloads it once. The studio does not need it.

To build it yourself: `setup/build_release --target <triple>` (`aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-pc-windows-msvc` or `x86_64-unknown-linux-gnu`) writes `release-dist/formrec-<version>-<platform>.zip`, and on Windows the `-setup.exe` too. With `APPLE_SIGNING_IDENTITY` set it signs with the hardened runtime, notarizes and staples; without it the app is signed ad hoc.

## Android

FormREC for Android (from 0.15.0) runs on Android 14 or newer, on 64-bit ARM tablets, phones and desktop-mode devices (DeX, Chromebook-class): `formrec-<version>-android-arm64.apk`, built by FormCompiler with `setup/build_android`. It is the same window as on the desktop, in an Android WebView: the desktop layout on a wide window with a keyboard and mouse, a touch-sized one on a tablet, and the full menu row on every screen, scrolling sideways on a narrow phone.

- **Record the screen and the camera.** Studio (or File, New Recording) has one panel: what to record (the screen, the front or back camera, the screen with the camera as a bubble, or the camera with your effects), a title, the microphone switch, Record and Stop. Android asks before every screen take which screen to record and, the first time, for the camera and the microphone. While it records, a notification says so and has a Stop button. The take is encoded on the device (H.264 video, AAC sound, MP4) and lands in the library; with the screen and the camera, the camera plays as the bubble over the screen.
- **Effects.** View, Camera and effects works as on the desktop (mirror, touch-up, auto light, background blur or picture, colour filters, the avatar), and "The camera with your effects" records a take through them. In the player, the bubble's layout and the Noise filter work as on the desktop.
- **Transcripts.** Transcribe in a recording's Transcript panel transcribes on the device with Whisper (WebGPU when the device has it). The speech model, about 80 MB, is downloaded once from huggingface.co after you agree. Captions, the transcript downloads and Ask use it.
- **Library and player.** Every take plays in FormREC's own player. A video another app shares or opens with FormREC (MP4 or WebM) becomes a recording.
- **Save.** File, Save to This Device, and every download or export in the window, open Android's save sheet, so you choose the folder and the name.
- **Ask and providers.** Settings, AI has the same providers as the desktop (OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama at any address, LM Studio, or your own), with keys sealed on the device by a key in the Android Keystore. Ask answers from your recordings' titles, summaries, dates and transcripts.
- **Agents.** The agent dock lists Ask, Ollama when a server answers at its address, and Claude Code, Codex, OpenCode and Grok Build when they are installed in Termux; it starts them in Termux. Termux needs two things once: FormREC allowed to run commands in Termux (Android settings, Apps, FormREC, Permissions), and `allow-external-apps=true` in `~/.termux/termux.properties`. Until then the dock explains these two steps.
- **Edit and export.** A recording's editor trims the start and end, cuts ranges out, splits, moves and removes spans, keeps versions, and exports the edited take as MP4 through the save sheet. When every kept span starts on a key frame the export copies the footage as it is; otherwise it encodes again, so each cut lands on its exact frame. With the screen and the camera, the export is the screen picture.
- **On the desktop only.** Guests (they join through the HTTPS guest listener the desktop engine runs on the network), Live (published to RTMP through FFmpeg and a loopback forwarder), the editor's other tools (clips from other files, music, frame and background, noise reduction, replaced speech, burnt-in captions, the bubble composed into an export, WebM, GIF and sound-only exports, which render with FFmpeg), walkthroughs an agent records in a headless Chromium, and FormREC's MCP server, which is part of the desktop engine.

How it is built: `android/README.md`.

## Demos

Five demos ship inside FormREC, each a finished recording. Open them from Home (Demos), the sidebar (Learn) or Help > Demo. A demo opens in the player under a Demo bar with a way back to Home; it is never added to your library and cannot be deleted or sent to FormCut from there.

| Demo | What it shows |
|---|---|
| [A FormVis walkthrough, narrated](demos/formvis-walkthrough/README.md) | FormVis's video as the screen track, a narrator in a camera bubble, the narration and the soundtrack on their own tracks, a chapter per tool, captions and viewer comments. |
| [A FormPortal walkthrough, narrated](demos/formportal-walkthrough/README.md) | The same for FormPortal, the installer for the Form apps: install, update and go back, files with history, agents. |
| [A tour of FormREC](demos/self-tour/README.md) | A walkthrough an agent made with no person: Home, the library, the studio and the player, each chapter linked to the code that draws it. |
| [A studio take with a guest](demos/studio-guest/README.md) | A host and a guest on the same network, every camera and microphone on its own track at its offset. |
| [A podcast episode with two speakers](demos/podcast-episode/README.md) | A short show with a host and a guest: each voice and camera on its own track, captions naming who speaks, a chapter per part. |

`npm run build && node scripts/make-demos.mjs` remakes the first two from nothing (generated pictures and voices, a real take in two browsers, the self tour recorded headless), `node scripts/make-podcast-demo.mjs` remakes the podcast with ffmpeg alone, and `node scripts/make-walkthrough-demos.mjs` remakes the FormVis and FormPortal walkthroughs from their videos on formai.tools; see each demo's CREDITS.md. [demos/README.md](demos/README.md) says where to drop the full walkthrough videos so the next build uses them.

### Templates

[`templates/`](templates/README.md) holds 41 starting points, listed with a name and description in `templates/index.json`:

- 26 scripts for the studio's Script mode (product demo, bug report, code review, onboarding, weekly update, sales intro, podcast intro and outro, interview questions, course lesson and more). Load one with Script file; each paragraph becomes a chapter as you read it.
- 15 walkthroughs of FormREC's own views, with each step linked to its code. `formrec validate templates/walkthroughs/FILE.json --codebase .` checks one, and `formrec record templates/walkthroughs/FILE.json --base-url "$(formrec url)"` records it. Copy one as the start of a walkthrough of your own app.

## Run it from source

Prefer it in your browser, or want to contribute? Run the app straight from this repo.

**Requires:** Node.js 22 or newer. FFmpeg is optional (it adds MP4 export). The desktop shell also needs Rust and the Tauri 2 system packages.

```sh
git clone git@github.com:nodemode-dev/formREC.git
cd formREC
./formrec_oc_install   # installs the packages and the recorder's browser, and compiles the server and the client
./formrec              # the server at http://127.0.0.1:8770 with the client recompiling as you edit, the page opened
```

Like the rest of the Form family, the launchers are in three places: `formrec`, `formrec_oc_install` and `build_app` at the root; `web/boot_frontend` and `web/oc_install` for the client; `tools/boot_backend` and `tools/oc_install` for the server. `./formrec backend` or `./formrec frontend` runs one half, `./formrec desktop dev` opens the desktop window instead, `./build_app` builds the desktop app for this computer (`--server-only` compiles just the server) and `./formrec help` lists the rest. On Windows each has a `.bat` twin: `formrec_oc_install.bat`, `formrec.bat`, `build_app.bat`.

Without the launchers it is:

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

That example tours FormREC's own UI with anchors into this repo (run `serve` first).

## Built for agents

Connect an agent in one of four ways, or over HTTP:

- **In the app:** Settings, Agents. Claude Code, Codex, Cursor, Claude Desktop and VS Code each have the exact text to paste, a Copy button, Connect (writes it for you, with a backup) and whether it is connected.
- **From a terminal:** `formrec agents install` (from a checkout, `npm run agents -- install`) connects Claude Code, Codex and Cursor for your account; name `desktop` or `vscode` to add those, `--dry-run` to see what it would change. `formrec agents status` says what is connected. It registers the installed app's `formrec-desktop mcp` when the app is on this computer (it brings its own Node), else this Node by its absolute path.
- **By hand:** `formrec run mcp` starts the MCP server on stdio, as in every Form app (`formrec-desktop run mcp` with the installed app); `formrec run mcp --check` prints its version and how many tools it has.
- **As a Claude Code plugin:** `.claude-plugin/` carries the server and both skills (`/plugin marketplace add nodemode-dev/formREC`, then `/plugin install formrec@formrec`; it runs the checkout's build).
- **Over HTTP:** the app serves the same tools at `/mcp` (Streamable HTTP, with a bearer token), and `formrec mcp --http` runs them on port 8775. An agent somewhere else connects to your relay with OAuth 2.1: its `/mcp` works over what is published there, as the person who approved the agent, and when you turn the bridge on, `/mcp/bridge` passes every call to this computer while it is online.

**Player links.** A link an agent gives you for a recording opens that recording's player and nothing else: it carries a key for that one recording, never the app's own token, so it cannot open your library, Settings or any other part of FormREC. To stop every player link given so far, choose Settings, Agents, Player links, Rotate (or run `formrec url --rotate-player-links`); agents give new links in their next answers. `formrec url` still prints the app's own address for you.

**Agents ask first.** An agent outside the window (the MCP token, `formrec mcp`, the relay's bridge) that calls a tool which changes something waits while the window asks you, per call and per tool, with the arguments it sent: Deny, Allow once or Always for that tool, refused after 90 seconds, and refused at once when no FormREC window is open. The app asks, not the agent's own process, so the tunnel, the phone listener, pairing codes and window commands are asked about at FormREC's own routes. Answering, the Outside agents choice, Settings, Agents, the relay, profiles, integrations and every other settings or credentials change belong to the window itself: it holds a key that lives only in memory for the run and is never written to disk (the address `formrec serve` prints carries a one-use code the page trades for it), so the run's token alone cannot make those changes (nor any other change: it can only look), and an agent driving the window cannot either, since the window sends that key on a change only from your own click or key. Agents you start in the Agent Dock are asked too before a tool that may destroy something or reach outside this computer. Library import and export reach the home and temporary folders only, never a FormREC data folder or a hidden folder, and never replace a file. `/mcp` takes the MCP token, never the run's token.

By hand, any MCP client:

```json
{ "mcpServers": { "formrec": { "command": "/Applications/FormREC.app/Contents/MacOS/formrec-desktop", "args": ["mcp"] } } }
```

or `"command": "/abs/path/to/node", "args": ["/path/to/formrec/dist/src/cli.js", "mcp"]`. Add `"--codebase", "/path/to/your/repo"` only if chapters should link to code: recording a website needs none. Code anchors are read only inside the codebases FormREC was given (`--codebase`, `FORMREC_CODEBASES`, else the folder it started in, unless that is your home folder or `/`); a walkthrough naming any other root is refused, and secret-looking files (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) are never shown.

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
| `formrec_demos` | the demos that ship with FormREC, with a player link for each |

**Everything you can do, an agent can do.** While a FormREC window is open, an agent sees its whole command registry (every page of the sidebar, every menu row, the studio's start, pause and stop, the drawing tools, the player, each action of a recording's menu, every control of Preferences and of the open page) and runs any of it as if you had clicked. What it changes with any tool shows in the window at once: the library, Home and the open player are drawn again, the player keeping its moment. Moving a recording to the Trash, sharing or publishing, and turning on the camera, microphone or screen ask you in the window every time, whichever agent asks and whatever you chose for it before; an agent can never change Outside agents itself. These tools are offered by the app, `formrec mcp` and `formrec mcp --http`, not by the relay:

| Tool | What it does |
|---|---|
| `formrec_window_commands` | every command of the open window, with its arguments and risk: pages, menus, the studio, the player, a recording's menus, Preferences, any control of the page |
| `formrec_window_command_run` | runs one in the window, which shows it at once; deleting, publishing and the camera, microphone or screen ask you there every time |
| `formrec_job_start` | runs any other tool in the background (record, export, transcribe, clips) and answers with a job id |
| `formrec_job_status`, `formrec_job_cancel` | a job's state, progress and result; stop it |

The feature modules add their own tools (editing, transcripts, sharing, comments, folders and more), listed from the live server in `.claude/skills/formrec-harness/references/feature-tools.md`. Two skills ship in `.claude/skills/` (mirrored in `.agents/skills/`, each with `EVALS.json`): `formrec-harness` for using FormREC through its tools and `formrec-skillset` for changing FormREC's code. This checkout carries `.mcp.json`, `.codex/config.toml`, `.cursor/mcp.json` and `.cursor/rules/formrec.mdc`.

## Public links

A share link works on this network by default. Two ways make it work for anyone on the internet, and the share dialog shows the public link first once either is on:

- **A relay you run.** `formrec relay` is a small server you deploy ([Cloud Run](relay/cloudrun.md), [a VPS](relay/vps.md) or the [Dockerfile](relay/Dockerfile)). In FormREC, Settings, Relay, paste its address and the enrollment code it printed, then choose "Publish to the relay" when you share. Your computer stays the source of truth: it pushes only what a share page reads, signed with its own key, and pulls back the views, comments and replies. With a seal key everything the relay keeps is sealed at rest (AES-256-GCM), media and every record alike. The relay also carries viewer sign-in, single sign-on and SCIM, team spaces, the hosted recorder SDK and remote agents over MCP. [`docs/relay.md`](docs/relay.md) has every setting.
- **A tunnel, no server.** Settings, Public link starts a Cloudflare quick tunnel (or your named tunnel, Tailscale Funnel or ngrok) to a share-only server on 127.0.0.1:8776. Links work while this computer is on.

Either way the public server answers the share routes only, with lower limits than the app, and never the library or the API.

## What it writes

`~/formrec/recordings/<id>/` (or `FORMREC_DATA`, folders 0700, files 0600): `recording.json`, one `track-<id>.webm` per source (studio; the camera and screen files are pictures only, with no sound) or `video.webm` (walkthroughs), `master-host-mic.wav` for a Voice master take, `captions.vtt`, `chapters.vtt`, `session.json` while recording and, for agent-made recordings, `walkthrough.json`; feature modules add their own files beside them. The video and the tracks are plain WebM: export or share them from FormREC, or open them in FormCut.

## Environment variables and ports

| Variable | Default | |
|---|---|---|
| `FORMREC_DATA` | `~/formrec` | library and token |
| `FORMREC_PORT` | `8770` | loopback only |
| `FORMREC_TOKEN` | made once in `<data>/token` (0600) | the API's session token |
| `FORMREC_FFMPEG` | `ffmpeg` on the PATH | used, when present, to give each track a seek index (stream copy, no re-encode) |
| `FORMCUT_ENGINE` | engine.json in FormCut's data folder | the FormCut to hand recordings to |
| `--guest-port` | `8771` | the guest listener, HTTPS on every interface, only while guests are on |
| `FORMREC_CODEBASES` | `--codebase`, else the current folder (none when that is your home folder or `/`) | folders code anchors may be read from (path-list) |
| `FORMREC_WHISPER` | `whisper-cli`, `whisper-cpp` or `main` on the PATH | whisper.cpp for local transcription (models download only when you ask, checked by SHA-256) |
| `FORMREC_RNNOISE_MODEL` | none: FFmpeg's `afftdn` | an RNNoise model file for exports' noise reduction (`arnndn`); the live noise filter uses the bundled RNNoise module |
| `FORMREC_RELAY_URL`, `FORMREC_RELAY_DATA`, `PORT`, `FORMREC_RELAY_SEAL_KEY`, `FORMREC_RELAY_TRUST_PROXY` | see [`docs/relay.md`](docs/relay.md) | the relay (`formrec relay`) |

Ports: 8770 the command line's app, 8772 the desktop app, 8775 `formrec mcp --http` and 8776 the tunnel's share server are on 127.0.0.1; 8771 guests (HTTPS, only while guests are on), 8773 share links and 8774 the recorder SDK listen on this network while they are turned on; 8780 is the relay, on the server you deploy it to.

## Develop

`npm run check` type-checks the server and the client; `npm test` runs the full suite (unit, server, MCP and real headless recordings, about an hour); `npm run test:critical` runs the critical-path suite, the files listed in `vitest.critical.config.ts` (56 files on the paths that must never break: the window and its shell, recording a take, the library, the player and sharing, MCP and the agents with the MCP hardening standard, documents, demos, settings, version sites and notices: about four minutes on two cores); `npm run coverage` adds coverage to the full suite. Pull requests run the critical suite (`.github/workflows/ci.yml`, within 7 minutes); the full suite runs only when a maintainer starts it by hand (Actions, full suite, Run workflow; `.github/workflows/full-suite.yml`), not on pushes to main or on a schedule; `npm run agents:check` checks the skills' tool references against the server and the skills, EVALS.json and plugin against the family's limits. The desktop shell is in `src-tauri/` (`cargo check` there). See `CLAUDE.md` for the rules and `docs/DESIGN.md` for where FormREC is going.

**Contributing:** fork, keep changes to one thing, and open a pull request into `main`; packaging and releases are left to FormCompiler. See [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) and [`SECURITY.md`](SECURITY.md) (security problems are reported privately, never in a public issue).

## Repository

| Path | What it is |
|---|---|
| `src/` · `shared/` | The server (Node 22, TypeScript) and the modules it shares with the window |
| `web/` | The window: vanilla TypeScript, no framework |
| `src-tauri/` | The Tauri 2 desktop shell, which runs the server as a Node sidecar |
| `extension/` · `relay/` | The browser extension · the files for deploying the relay |
| `setup/` · `tools/` · `scripts/` · `tests/` | Build and packaging · the launchers' halves · agent and demo scripts · the vitest suite |
| `docs/` · `demos/` · `examples/` | The manual and parity tables · the two bundled demos · example walkthroughs |

Agents: [`CLAUDE.md`](CLAUDE.md), [`AGENTS.md`](AGENTS.md)

<br>

---

## Maintainers

| Maintainer | Role |
|---|---|
| [@nodemode-ai](https://github.com/nodemode-ai) | Owner |
| [@gbarnai](https://github.com/gbarnai) | Co-owner |

Code owners are set in [`.github/CODEOWNERS`](.github/CODEOWNERS).

## License

FormREC is licensed under the Apache License 2.0 ([`LICENSE`](LICENSE), SPDX `Apache-2.0`). Copyright 2026 NodeAgentc, Inc. Third-party notices: [`NOTICE.md`](NOTICE.md).

<sub>Screenshot content: FormREC 0.12.0 with the FormVis walkthrough demo, made with this project's own tools from FormVis's walkthrough video.</sub>
