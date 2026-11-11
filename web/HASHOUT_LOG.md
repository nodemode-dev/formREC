# web HASHOUT log

The client's decisions and why, newest last. Read before changing `web/`.

Current build version: v0.8.0
Last updated: 2026-11-11 · v0.8.0 one player bar and the 0.8.0 views (#player-bar-share)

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

## v0.5.0 · share pages that reach anyone {#share-050}

- refers-to: share.html (`rel=expect` render blocking), src/share-view.ts (quality control, sign-in forms, noise filter, avatar layer), styles/share.css, styles/avatar.css, src/features/share.ts (`shareDialogSlots`, the link heading, the qualities line), src/features/share-auth.ts, src/features/tunnel.ts, src/features/relay.ts
- logged: v0.5.0 · 2026-11-10

The same share page now serves the LAN, the tunnel and the relay, so everything on it is drawn by the server in the first frame. Share pages are render-blocked until their whole body is parsed (`<link rel="expect" href="#sv-end" blocking="render">`): under CPU throttling Chrome painted half-parsed sign-in gates, which was a real layout shift. The quality control is a fixed-width select drawn by the server; switching holds the last frame on a canvas that is always in the DOM, and painters and event reports pause during the swap so no call to action or chapter flickers. Auto fits the rendered height times the pixel ratio (5% slack) and the connection. The sign-in note reserves four lines because the email form's answer fills it in place. The avatar's box is reserved in the server's HTML before it draws. The share dialog owns a reserved slot row that the tunnel and the relay fill; its heading is "Link" because public links come first.

## v0.5.0 · Settings for twenty-five features {#settings-050}

- refers-to: src/features/mail.ts, roles.ts, sso.ts, integrations-apps.ts, integrations-apps-list.ts, integrations-recsdk.ts, analytics.ts, transcripts-settings.ts, agents.ts (Over HTTP, Through the relay), effects.ts (noise), meetings-settings.ts, workspace.ts (Policies defaults, the player Settings panel); index.html (title-bar workspace switcher)
- logged: v0.5.0 · 2026-11-10

Every new section is built whole when Settings is built and filled in place from its API, so nothing is inserted later: the twelve app rows are static (a test pins them to the server's list), the email providers are all on the page with the chosen one marked, model and destination lists have reserved heights, status slots have fixed widths with ellipsis (a changing message once widened one by 0.0015), and secrets are never read back (fields say "saved"). The workspace switcher's name has a fixed width. Measured CLS was 0 for each section under 4x throttling.

## v0.5.0 · the studio, the player and the phone {#capture-web-050}

- refers-to: src/features/transcripts-live.ts, transcripts-live-worklet.ts, effects-noise*.ts, desktop-display.ts, desktop-panels.ts, meetings-offer.ts, avatar-studio.ts, export-control.ts, wtdiff-panel.ts, phone-sw.ts, phone-queue.ts, ai-ask.ts, library.ts; ../shared/*
- logged: v0.5.0 · 2026-11-10

Live captions sit in a strip placed in the stage in the first frame with a fixed height and toggled by visibility, never drawn into the compositor, so never in the recording; the microphone is tapped by an AudioWorklet file because the CSP forbids blob workers. RNNoise runs from Jitsi's raw wasm with FormRec's own loader (the emscripten glue is not shipped), compiled on the main thread and instantiated in the worklet; the dry path is delayed one frame so strength mixes do not comb, and the player's filter routes media elements into Web Audio once and switches by message, so it never pauses. The display picker cannot preselect a display (no web engine allows it), so it checks the captured size against the pick. The consent indicator and the meeting offer are fixed-position. The export control's main part is left-aligned because a centred label shifted its icon when it became "Rendering N%". Phone chunks are mirrored into IndexedDB and replayed against the server's chunk count, so the page and the worker can race without sending anything twice. Ask's citations are anchors that store the seek before navigating. Pure modules the server also uses live in `shared/` and are flattened into `dist/web`, so their URLs did not change.

## v0.5.0 · Zoom in Settings and the Library {#zoom-web}

- refers-to: src/features/zoom.ts `zoomSettings`, features/integrations-settings.ts, library.ts, library-model.ts `Filters.zoom`; ../styles/zoom.css
- logged: v0.5.0 · 2026-11-10

The Zoom block is built once inside Settings, Integrations and filled in place: both connection methods' fields are always on the page, the one that does not apply disabled rather than hidden, the meetings list has a fixed height and the status lines reserve their line, so loading 30 meetings and then the next 30 moves nothing (CLS 0 at 4x throttling). The PKCE sign-in opens Zoom's page in a new window and polls the connection every 2 seconds for up to 5 minutes. The Library's "Zoom meetings" filter (`data-library-filter="zoom"`) is an id set fetched with the overview, so the toolbar never shifts; it is current as of the last time the Library view was built.

## v0.5.0 · what the studio proof found {#studio-proof}

- refers-to: src/studio-panels.ts `notesPanel`, studio.ts slides and `buttons`, ../styles/studio.css; ../../tests/studio-proof-e2e.test.ts
- logged: v0.5.0 · 2026-11-10

The teleprompter keeps its position as a fraction and assigns it to `scrollTop`, because Chromium rounds `scrollTop` at device scale 1: at speeds 1 to 4 (the default is 2) it never moved. The hidden-controls hint toggles `visibility` instead of `display`, so its place is reserved (it measured 0.00063 of layout shift at 4x throttling). Slide images are blob URLs the page makes, which the page's CSP now allows. Slides change with the Next and Previous buttons only, and a slide change makes no chapter (until 0.6.0, below).

## v0.6.0 · slides, the live switch, landscape and the Zoom filter {#web-060}

- refers-to: src/studio.ts `goSlide` `slideTitle`, src/marks.ts `add`; src/workspace-live.ts `moveToWorkspace`, src/features/roles.ts, src/features/workspace.ts; ../styles/effects.css, desktop.css, avatar.css, src/desktop-bubble.ts; src/library.ts `refreshZoom`
- logged: v0.6.0 · 2026-11-10

Each slide change while recording adds a mark through the marks panel's `add` (one `push` with the M key), titled by the image's name without its extension or "Slide N", the first at 0. Slide keys are one document listener tied to the studio's lifetime: PageDown, ArrowRight and Space forward, PageUp and ArrowLeft back, only in the Slides layout with a slide loaded, never with a modifier held (the Alt+Shift commands stay), never from a text field, select, summary, link, dialog, menu or slider, and Space never from a button, where it presses it. A live workspace switch polls the new address's `/api/info` and then `location.replace`s it, building nothing while it waits; Settings' row button reads "Switch to". The landscape bubble is 16:9 with a `6% / 10.667%` radius; the desktop bubble window stays square and draws it centred. The Library's Zoom filter reads the imported list with every in-place reload and again when it is turned on, so it follows meetings imported while the view is open.

## v0.7.0 · the player's own control bar {#player-bar}

- refers-to: src/player-controls.ts `controlBar` `chapterSegments`, src/player-keys.ts, src/player.ts `view`, src/sync.ts `place`, src/features/registry.ts `playerControls`, src/features/transcripts.ts `ccAction`, src/features/transcripts-logic.ts `DEFAULT_PREFS` `readPrefs`; ../views.css (the player and the control bar), ../styles/transcripts.css; ../../tests/player-controls.test.ts, player-controls-e2e.test.ts
- logged: v0.7.0 · 2026-11-10

The owner's report, in Firefox at 1190 by 628: the demo's controls were cut off, the captions were far too high and the picture-in-picture button was in an odd place. All three had one cause, in Chromium too. `.rv-stage-screen` was a grid with an auto track, and a 16:10 walkthrough at full width grew that track past its 16:9 box, so the box's `overflow: hidden` cut off the bottom of the picture and the browser's controls. The captions sat at 80 percent of the taller element, and Firefox centred its "Pop out this video" toggle on the hidden part. The fix has four parts. The stage's grid has one `minmax(0, 1fr)` track, and the player's box takes the recording's shape when it knows it (`rec.viewport`, set as `--stage-ar` before the first paint). The browser's controls are replaced by FormRec's bar under the picture, the same in every engine: play, the time (wide enough for the longest time from the first frame), a scrubber that is a `role="slider"` with the chapters marked by gaps and a fixed-size tip naming the time and the chapter, volume, the buttons features add (`playerControls`; captions moved there from the header, so demos have them), speed, picture in picture and full screen (the frame, so the bar stays). The keys are the share page's (`player-keys.ts`; the share page keeps its own copy because its pages are served from a fixed set of files, and a test keeps them equal), with arrows taken only while the player or nothing has the focus. Firefox implements the picture-in-picture API now but still lays its own toggle over every video; `disablepictureinpicture="true"` (Firefox reads only that value) removes it, and the bar's button lifts the attribute while the picture is popped out, because the attribute also refuses the page's request. Captions default to 87 percent and are sized by the picture's height (`cqh` on the stage's size container). The old default 0.5 by 0.8 was stored with every other caption choice, so it is read as never moved. Every state is an attribute on the frame or a custom property read by a transform, so playing, seeking and hovering measure 0 layout shift at 4x throttling. That includes the tip, which is one size whatever chapter it names. Once the whole picture showed, an agent's walkthrough had its words twice: the headless recorder draws each step's words in a caption bar at the foot of the page (src/runner/overlay.ts), and the captions layer laid the same words over it. Over a walkthrough the headless recorder made (source agent; mode alone defaults to walkthrough), the layer now shows only a translation chosen in the Transcript panel, and the CC button's title says so.

## v0.7.0 · form.md in place of Notion {#formmd-web}

- refers-to: src/features/integrations-formmd.ts, integrations-settings.ts, integrations-send.ts, integrations-apps.ts, integrations-apps-list.ts; ../../tests/integrations-formmd-e2e.test.ts
- logged: v0.7.0 · 2026-11-10

Settings, Integrations has a form.md block in Notion's place: the address (http://127.0.0.1:8750 as the placeholder), a write-only personal API token, Load workspaces filling a select of fixed size, a parent page, the transcript checkbox, and Save, Test and Disconnect. It is built once before the first paint, and the result line has a fixed size. The Send to menu offers Publish to form.md, with or without the transcript, and its status line says Created or Updated and gives the page's link. An app with no fields (form.md's) has no Save button in the Apps list. Shift is 0 at 4x throttling in Settings and in the menu.

## v0.8.0 · one player bar, app and share page {#player-bar-share}

- refers-to: src/player-controls.ts (`host`, `speed`, `onCaptions`, `onTheatre`), src/player-keys.ts, src/share-view.ts, ../styles/player-bar.css, ../styles/share.css; ../../src/features/share/page.ts and listener.ts STATIC; ../../tests/share-bar-e2e.test.ts
- logged: v0.8.0 · 2026-11-11

The share page no longer has its own bar or its own copy of the keys. `share-view.ts` calls `controlBar`, and the bar's files (player-controls.js, player-keys.js, view-kit.js, player-bar.css) are on share's fixed list and in the static export, so the LAN listener, the tunnel and the relay serve the same module. The bar's styles moved from views.css to styles/player-bar.css, scoped by `[data-pc-frame]`, so both pages load one stylesheet. The server writes the bar's element at its final size and the module takes it as `host`, so nothing is inserted into the layout. Full screen takes the frame (picture and bar) while a slot keeps the frame's room. Captions, theatre and quality are the share page's extras on the bar. The frame fits the window, its width the smaller of the page and the room left under the head times 16:9. Firefox has no layout-shift API and cannot be throttled by Playwright, so there the test samples every box on every frame, unthrottled.

## v0.8.0 · the shell paints mid-parse {#shell-midparse-shift}

- refers-to: ../app.css (`.side-foot`, `.titlebar-tools`, `.side-brand-text`, `.status-where`); ../../tests/desktop-native-panels.test.ts
- logged: v0.8.0 · 2026-11-11

The 0.0003 shift 0.7.0's full run saw once was not the desktop panels. Under CPU load Chromium paints index.html before the parser reaches the last children of the title bar's tools, the sidebar's brand and footer and the status line, and each grew when parsing finished (layout-shift sources: the footer 52 to 90 high, the tools 28 to 92 wide, the brand text 69x20 to 92x35, the status place 6x6 to 124x18). Each box now reserves its fully parsed size; the threshold is unchanged. The test throttles at 4x and 8x in the shell and in a tab and prints the moved nodes when it fails.

## v0.8.0 · the 0.8.0 views {#views-080}

- refers-to: src/interactive-view.ts, interactive-editor.ts, autozoom-panel.ts, annotate-preview.ts, keycast-layer.ts, keycast-panel.ts, keycast-share.ts, redact-panel.ts, clips-view.ts, features/live.ts, desktop-native.ts, ai-jira.ts, ai-panel.ts (`data-ai-scenes`); ../styles/interactive.css, autozoom.css, keycast.css, redact.css, clips.css, live.css, desktop-native.css
- logged: v0.8.0 · 2026-11-11

Each new view is built once in the first frame at its final size and changed only through attributes, text and custom properties. The interactive player is one import-free file used by the app, the share page and the zip, which inlines it as a module script that runs from file://; the share page's content policy forbids inline styles, so the hotspot is an SVG rect set by attributes, progress is a custom property set through the CSSOM, and the stage takes its shape from a spacer SVG the server writes. The keystrokes layer is absolutely placed, sized by container-query units, and only its opacity and transforms change. The Privacy and Clips lists have a fixed height with fixed rows (40 and 52 pixels), updated in place by id, and a removed clip's row is emptied rather than taken out. The live indicator is a fixed-size box in the record bar's status line, hidden by visibility. The hidden-controls hint in the same line is out of flow, anchored to the right beside that box (`--live-chip-w`): inline after the status text, it slid 101 pixels when the status changed from Ready to Recording, which the full run caught as a 0.0006 shift whose rects looked unchanged because the line clips it. The native-feed section of the Display panel is built at its size whether or not X11 is there, and the studio's stage says that the display is recorded directly. The scene chapters button sits in the chapters editor's existing tools slot and saves through the existing edit path only after a confirm. The Jira row is in the Prompt for agent dialog's first frame at a fixed height. Every one of them measured 0 layout shift at 4x CPU throttling in Chromium.

## v0.9.0 · the 0.9.0 views {#views-090}

- refers-to: src/live-view.ts, live-hls.ts, features/live.ts (the link section), player-controls.ts (`live`, `startPlay`), variants-panel.ts, features/variants.ts, interactive-view.ts, interactive-insights.ts, interactive-editor.ts, interactive-api.ts, features/documents.ts (`guideDialog`), features/agents.ts, redact-settings.ts; ../styles/live-view.css, live.css, variants.css, interactive.css, documents.css, agents.css, redact.css; ../../tests/live-link-e2e.test.ts, variants-panel-e2e.test.ts, demoplus-e2e.test.ts, documents-guide-e2e.test.ts, bridgescope-e2e.test.ts, redactmore-e2e.test.ts, play-refused-e2e.test.ts
- logged: v0.9.0 · 2026-11-11

The live link's viewer page is the share page's own frame (same tokens, same slot and bar sizes) with the notes for waiting, connecting, paused and ended all drawn in the first frame; the server's state is one attribute on the page, so a change of state moves nothing. The picture is played by our own loader (`live-hls.ts`): fMP4 segments appended in sequence mode into one source buffer, so the feed's pauses and restarts, which jump the segments' own clock, play on without a gap; the viewer joins two segments back and is moved to the edge if the buffer grows. The bar is the app's `controlBar` with a `live` form (play, mute, picture in picture and full screen; a LIVE button takes the scrubber's place and grows to the same width, and no seek keys), so it is the same size either way. The studio's link section is built once with every field in place (privacy, password, people, address, note), filled in place by attributes and text. The Variants panel exists in its first frame at a fixed size: the variables list, the values box, the progress bar, the status line and the variants list each scroll inside their own box, and the progress is a custom property read by a transform. The demo's language picker and the insights block (four tiles at zero and a list of a fixed height) are in the first frame, and switching language changes text and the address in place. The Guide dialog is built before `showModal`, with its summary written first, so it opens complete, and only the status text and the links change. The bridge's choice and deny list are static controls with a fixed-height note under the field for names that are no tool. The Redaction row in Settings starts in its default so the saved value moves nothing. A play the browser refuses is drawn by `startPlay` as an event on the media element that every bar listens to; the reason is an attribute on the frame, not a node. Each view except the play one measured 0 layout shift at 4x CPU throttling in Chromium; `play-refused-e2e` runs Chromium and Firefox, and the rest ran in Chromium only.
