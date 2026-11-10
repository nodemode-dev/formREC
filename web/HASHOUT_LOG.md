# web HASHOUT log

The client's decisions and why, newest last. Read before changing `web/`.

Current build version: v0.2.0
Last updated: 2026-11-10 · v0.2.0 the family shell, Home and the in-app demos (#shell-home-demos)

## v0.2.0 · the family shell, Home and the in-app demos {#shell-home-demos}

- refers-to: index.html (the shell), app.css (tokens), src/app.ts `route`, src/menus.ts `wireChrome` `markRoute`, src/home.ts `homeView`, src/demos.ts `DEMOS` `demoFile`, src/player.ts `demoView` `view`, src/studio.ts `studioView(preset)`
- logged: v0.2.0 · 2026-11-10

The shell (title bar with the mark, File and Help menus, Home, Library and Studio tabs, status bar) is static markup in `index.html`, laid out as a three-row grid, so the first frame is the final frame and a view only fills `#view`. Colours, radii, type and z-index come from the tokens at the top of `app.css`: the Form family's (formvis's names and values: orange accent, `--bg-*`, `--text-*`, `--border-*`), with the older short names (`--bg`, `--panel`, `--line`, `--text`, `--muted`, `--accent`) kept as aliases so the existing rules did not change. Light follows the system.

Home is drawn synchronously (Start, Demos, a reserved Recent area of fixed minimum height, last on the page) and only the Recent cards arrive from the API, so loading Home shifts nothing: measured 0 with Chromium's layout-shift observer at 4x CPU throttling, dark and light. The demo posters have width and height and a 16:9 box with `height: auto`; without `height: auto` the height attribute won and the poster was 360 px tall.

A demo is a finished recording in `demos/<id>/`, copied to `dist/web/demos` by `scripts/copy-web.mjs`. `demoView` fetches its `recording.json` and plays its files from `/demos/<id>/`, through the same `view` as the player with a `Src` function instead of `api.media`, so the walkthrough stage, the track stage and the chapters are the library's own code. In a demo the player shows a Demo bar with Back to Home and leaves out Delete and Open in FormCut, and nothing reaches the library. The demo ids are listed three times on purpose (`demos.ts`, the server's `DEMO_IDS`, the Help menu in `index.html`); `tests/demos.test.ts` fails when they differ.

The menus are links and buttons found by `data-menu`, `data-cmd` and `data-demo`, never by text; the self tour finds the tabs by `data-route`, because "Library" also matches "Open the library" on Home.
