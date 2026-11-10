# Changelog

FormRec's releases, newest first. Versions are X.YY.Z; the release commit is last in its pull request and moves every version site together (`tests/version-sites.test.ts`).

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
