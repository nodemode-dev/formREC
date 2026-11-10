# Changelog

FormRec's releases, newest first. Versions are X.YY.Z; the release commit is last in its pull request and moves every version site together (`tests/version-sites.test.ts`).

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
