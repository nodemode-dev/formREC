# web HASHOUT log

The client's decisions and why, newest last. Read before changing `web/`.

Current build version: v0.4.0
Last updated: 2026-11-10 · v0.4.0 the registry, and seventeen features in one window (#registry)

## v0.2.0 · the family shell, Home and the in-app demos {#shell-home-demos}

- refers-to: index.html (the shell), app.css (tokens), src/app.ts `route`, src/menus.ts `wireChrome` `markRoute`, src/home.ts `homeView`, src/demos.ts `DEMOS` `demoFile`, src/player.ts `demoView` `view`, src/studio.ts `studioView(preset)`
- logged: v0.2.0 · 2026-11-10

The shell (title bar with the mark, File and Help menus, Home, Library and Studio tabs, status bar) is static markup in `index.html`, laid out as a three-row grid, so the first frame is the final frame and a view only fills `#view`. Colours, radii, type and z-index come from the tokens at the top of `app.css`: the Form family's (formvis's names and values: orange accent, `--bg-*`, `--text-*`, `--border-*`), with the older short names (`--bg`, `--panel`, `--line`, `--text`, `--muted`, `--accent`) kept as aliases so the existing rules did not change. Light follows the system.

Home is drawn synchronously (Start, Demos, a reserved Recent area of fixed minimum height, last on the page) and only the Recent cards arrive from the API, so loading Home shifts nothing: measured 0 with Chromium's layout-shift observer at 4x CPU throttling, dark and light. The demo posters have width and height and a 16:9 box with `height: auto`; without `height: auto` the height attribute won and the poster was 360 px tall.

A demo is a finished recording in `demos/<id>/`, copied to `dist/web/demos` by `scripts/copy-web.mjs`. `demoView` fetches its `recording.json` and plays its files from `/demos/<id>/`, through the same `view` as the player with a `Src` function instead of `api.media`, so the walkthrough stage, the track stage and the chapters are the library's own code. In a demo the player shows a Demo bar with Back to Home and leaves out Delete and Open in FormCut, and nothing reaches the library. The demo ids are listed three times on purpose (`demos.ts`, the server's `DEMO_IDS`, the Help menu in `index.html`); `tests/demos.test.ts` fails when they differ.

The menus are links and buttons found by `data-menu`, `data-cmd` and `data-demo`, never by text; the self tour finds the tabs by `data-route`, because "Library" also matches "Open the library" on Home.

## v0.3.0 · the sidebar shell, Home's settings menu and Settings {#sidebar-settings}

- refers-to: index.html (title bar, sidebar, status bar, the Settings dialog), app.css (tokens), src/prepaint.ts, src/theme.ts `wireTheme`, src/prefs.ts `defaultMode`, src/settings.ts `wireSettings`, src/home.ts `homeView`, src/menus.ts `wireChrome` `markRoute`, src/app.ts `route` `countRecordings`, brand/
- logged: v0.3.0 · 2026-11-10

The owner compared FormRec with form.ext and FormPortal, whose Home feel is a persistent sidebar (the brand, views with counts, sections, Preferences at the foot) under a menu title bar. FormRec has three views and three Start modes, so a sidebar holds all of them without hiding anything: Home, Library (with its count), Studio; Record (Screen, Camera, Audio only); Learn (the two demos); Settings and About at the foot. It stays on every view and becomes an icon rail below 860 px. The `.tabs [data-route]` selectors stayed, so the self tour did not change.

"The settings menu of the homescreen" is FormVis's Home navigation with Preferences and Help at the foot. FormRec has it twice: the sidebar's foot, and a Settings menu button on Home holding the theme at hand and a jump to each section. Settings itself follows FormVis's Preferences: a floating rail of sections beside one scrolling page (Appearance, Recording, Guests, Library, Agents, About). It is static in `index.html` and filled by text writes, with fixed row heights and ellipsised values, so opening it and moving through it shifted 0. It reads only what `/api/info` and `/api/guests` already give; guests are turned on in the Studio, not here.

The theme is applied before the first paint by `/prepaint.js`, a classic script in `<head>` before `app.css`, because the CSP is `script-src 'self'` and allows no inline script. It sets `html[data-theme]` from `formrec.theme`; System removes the attribute and the `:root:not([data-theme])` media rule follows the system, which also covers the guest page where prepaint never runs. Checked by holding `app.css` and reading the attribute when the parser reached the link: a stored Dark on a light system was already dark with no paint. The default mode in Settings applies only to the bare `#/record` route, so Start actions and links keep the mode they name.

The menus open and close by delegation on the document, so a view can draw a `.menu` of its own (Home's) without being wired. The mark is the owner's in-app mark with its drop shadow, dark on dark and light on light, cropped to the artwork and saved at the sizes shown (20, 32, 64, 96 px slots at 1x and 2x); every `<img>` carries width and height.

## v0.3.0 · the working views in views.css {#views}

- refers-to: views.css, src/view-kit.ts, src/meter.ts, src/studio.ts, src/studio-guests.ts, src/marks.ts, src/library.ts, src/player.ts, guest.html, src/guest.ts
- logged: v0.3.0 · 2026-11-10

The Studio, Library, Player and guest page have their own stylesheet, loaded after `app.css` and scoped to `.rv` view roots, so the shell and the views were rebuilt in parallel without touching each other's rules. Its light tokens follow `html[data-theme]` like the shell, and the system where prepaint does not run. The look is FormVis's panels (a dark group head, uppercase muted titles, white call-to-action, its switch and segmented controls) with FormCut's track colours.

Nothing moves because space is reserved, not guessed: the stage is always a 16:9 box, the guest strip is always one tile high, status lines have a fixed height, the timer uses tabular figures, Pause and Resume share one width, Join becomes a disabled Joined button, and the Guests panel shows its off hint from the first frame (drawing it after `/api/guests` answered moved the Tracks panel by 35 px). Live lists (guest tiles, people, the chapter now-mark, the guest state pill) are updated in place and only when something changed, so video elements keep their streams on the polls. The microphone meter is a fixed bar scaled with a transform, read once per frame from an AnalyserNode. Measured at 4x CPU throttling: Get ready in camera and audio mode, a guest joining, recording with marks open, and loading Home, Library, Studio and Player in both themes all shift 0. The demo player measures about 0.0015, all of it Chromium's own video control bar settling inside the fixed video box once the duration is known (shadow DOM, not page layout).

The guest page draws its own icons rather than importing `view-kit.js`, because the guest listener serves a fixed list of files; `views.css` joined that list.

## v0.4.0 · the registry, and seventeen features in one window {#registry}

- refers-to: src/features/registry.ts (player panels, actions, layers, recording actions, Settings sections, routes, studio plugins, commands), src/features/index.ts, src/player.ts `sideTabs` `moreMenu`, src/settings.ts `addFeatureSections`, src/app.ts `shortcutMatches` `wireCommands`, src/menus.ts `markRoute`, index.html (sidebar Share and follow, one stylesheet per feature in styles/), views.css (player head, side tabs, More menu), app.css (Settings rail)
- logged: v0.4.0 · 2026-11-10

Every feature registers what it draws when its module loads, before the first route, so the player, Settings, the studio and the router draw each slot in the view's first frame and nothing is inserted into a live view. The player's side column is tabs (Chapters, then each feature's panel; every page exists, one is shown), its header row holds the actions and a More menu of recording actions, and layers sit over the picture or under it. Settings adds feature sections to the rail before About; with twenty sections the rail scrolls inside the dialog. Shortcuts match the key code as well as the key, because Option changes the key on a Mac.

With ten feature actions the player's title had a narrow column beside them, so the title keeps its own line and the actions wrap on a row under it (the More menu opens to the right, clear of the sidebar). The engage timeline's playhead moves by transform, since moving it with left counted as a layout shift four times a second. Measured at 4x CPU throttling on every view and state (160 of them, dark and light, 1440 and 1280): 0, except the walkthrough player's 0.0015, which is Chromium's own video controls settling inside the fixed video box (shadow DOM).
