# Changelog

FormRec's releases, newest first. Versions are X.YY.Z; the release commit is last in its pull request and moves every version site together (`tests/version-sites.test.ts`).

## v0.2.0 · 2026-11-10

- The family shell: the Form family's tokens (dark by default, light with the system), a title bar with the FormRec mark, File and Help menus and the Home, Library and Studio tabs, and a status bar with the version. The shell is in `index.html` from the first frame, so nothing moves when a view fills in.
- Home: start a screen, camera or audio-only recording (the studio opens with that mode chosen), open a demo, or pick up one of the six latest recordings. The library moves to `#/library`.
- Two demos open inside the app, from Home and from Help > Demo: a tour of FormRec made by an agent with no person, and a studio take with a guest on the same network. Each is a finished recording under `demos/<id>/`, served read only from a fixed list of demos and files and opened in the player under a Demo bar; it never enters the library. `scripts/make-demos.mjs` remakes both.
- `GET /api/info` reports the version.
- The README in the family layout, with the FormRec icon (`assets/app-icon/`) and screenshots.
- NOTICE.md, this changelog, HASHOUT logs for the client and the server, and a test that every version site agrees.

## v0.1.0 · 2026-11-09

- FormRec (renamed from froom): the studio with a track per source, guests on the local network, Open in FormCut, walkthroughs made by an agent over MCP with chapters linked to the UI and the code.
