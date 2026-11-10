# FormRec

A simple recording studio over the form family: each source recorded to its own track and uploaded as it records, guests on the local network who record themselves, a hand-off to FormCut for editing, and walkthroughs made by an agent over MCP with chapters linked to the UI and the code. FormRec records; it does not edit (FormCut and FormWav do). Part of the form family (repository `nodemode-dev/formrec`, renamed from froom on 2026-11-09).

The app is FormRec (window title, brand, docs headings). The CLI and package `formrec`, the `formrec_*` MCP tools, `FORMREC_*` variables, the data folder `~/formrec`, the `formrec.` storage prefix and the `"formrec": 1` format key stay lower case: they are names programs read, not the name people see.

## Layout

- `src/model/` the formats. `walkthrough.ts`: the script an agent writes (steps, actions, targets, UI and code anchors), parsed with zod. `recording.ts`: a finished recording (chapters with resolved anchors). `person.ts`: a person's recording (marks become chapters). `anchor-text.ts`: anchors typed as text.
- `src/anchors/` resolving code anchors: `resolve.ts` (inside-root check through symlinks, symbol lookup, range check, snippet), `git.ts` (head commit, forge links).
- `src/runner/` the headless recorder: `headless.ts` drives Playwright with video recording, `overlay.ts` is the cursor, ring and caption bar injected into the page, `locate.ts` turns targets into locators and sets the reading time.
- `src/store/` `config.ts` (FORMREC_* settings), `library.ts` (one folder per recording, atomic writes), `sessions.ts` (a take's state and its tracks, chunks appended in order, one writer per track).
- `src/studio/` `finish.ts` (a stopped session becomes a recording: offsets, main picture, chapters), `remux.ts` (FFmpeg stream copy for a seek index, when present).
- `src/guests/` the local-network guests: `server.ts` (the HTTPS guest listener and its only routes), `devices.ts` (pairing codes and device cookies, after formwav's remote.py), `room.ts` (presence and WebRTC signalling), `tls.ts` (the certificate for this computer's addresses).
- `src/handoff/formcut.ts` open a recording in FormCut over its engine's JSON-RPC.
- `src/app.ts` assembles the loopback server, the studio routes (`server/studio-routes.ts`) and the guest listener.
- `src/server/` the loopback API and the client: route list in `http.ts`'s header comment; `token.ts`; `files.ts` (ranged media, capped uploads).
- `src/mcp/` `tools.ts` (handlers, testable without a transport), `server.ts` (stdio MCP), `guide.ts` (what agents read first).
- `web/` the client: vanilla TypeScript, no framework, no bundler. The family shell is static in `index.html` (title bar with the FormRec, File, View and Help menus, the sidebar with the `.tabs [data-route]` views, Record and Learn, the status bar, and the Settings `<dialog>`; `menus.ts` opens menus by delegation) and every colour, radius, size and z-index is a token at the top of `app.css`. The theme is set before the first paint by `prepaint.ts` (served as `/prepaint.js`, before `app.css`); `theme.ts` keeps it, `prefs.ts` the default mode, `settings.ts` fills Settings. The official mark and favicon are in `web/brand/`, served at `/brand/:file` from `BRAND_FILES` in `src/server/http.ts`. The working views (Studio, Library, Player, guest page) are styled by `views.css`, loaded after `app.css` and scoped to `.rv` roots, with `view-kit.ts` (inline SVG icons, panels, fields) and `meter.ts`. Home (`home.ts`): Start, Demos, recent recordings, and the Settings menu. Demos (`demos.ts`, `player.ts` `demoView`): the finished recordings in `demos/<id>/`, opened in the player under a Demo bar, never in the library; the ids are also in `src/server/http.ts` `DEMO_IDS` and the Help menu, and `scripts/make-demos.mjs` remakes them. Library; studio (`studio.ts`, `marks.ts`, `studio-guests.ts`); capture and chunked upload (`capture.ts`, `uploader.ts`); the call (`rtc.ts`, host-side mix-minus); the guest page (`guest.html`, `guest.ts`); the player (`player.ts`, `sync.ts` keeps tracks in step).
- `examples/` walkthroughs. `formrec-self-tour.json` tours formrec's own UI.
- `src-tauri/` the desktop app: a Tauri 2 window around `formrec serve --desktop` (`src/cli.ts`) run by a bundled Node 22 (`formrec-node`); `reveal.rs` keeps the window hidden until the page calls `app_ready`, `menu.rs` is the native menu (hash routes). `setup/stage_desktop` stages `dist`, the production dependencies and the pinned Node runtime; `setup/build_release --target <triple>` is what FormCompiler runs (signing, notarization, the stapling retry, the seal check). FormCompiler's entry is `apps/formrec.json` in nodemode-dev/formcompiler; the version source is `src-tauri/tauri.conf.json`.
- Agents: `src/mcp/demos.ts` (`formrec_demos`), the skills `formrec-harness` and `formrec-skillset` in `.claude/skills/` (mirrored in `.agents/skills/`), the checkout's `.mcp.json`, `.codex/config.toml` and `.cursor/mcp.json`, and `scripts/agents.mjs` (`install`, `status`, `sync [--check]`; `npm run agents:check` in CI via `.github/workflows/agents.yml`). Change a tool, then `npm run agents:sync`.

## Checks

`npm run check` (tsc for server and client), `npm test` (builds, then vitest; includes real headless recordings and the studio in Chromium with fake camera and microphone, host and guest, needs `npx playwright install chromium`), `npm run coverage` (keep it above 80%). CI runs the same.

## Rules

- The main server listens on 127.0.0.1 only and answers only loopback host names (DNS rebinding). The guest listener is the one thing on the network: HTTPS, on only while guests are turned on, serving the guest page and the guest API and nothing else. A guest writes only its own tracks, only in the room's current session, and signals only the host. Every loopback `/api` route needs the run's token; media take it as `?token=` because the video element fetches them itself. The loopback server sets no cookies; the guest listener's only cookie is the paired device's (HttpOnly, Secure, SameSite=Strict).
- Code anchors and walkthroughs are untrusted input from agents and people. The codebase root a walkthrough names must sit inside a root the operator gave (`anchors/codebase.ts`); never read a file outside it, including through symlinks; never show secret-looking files (`looksSecret`); never serve a file by a name the request chose (library files come from a fixed list).
- Recordings are private: data folders 0700, files 0600. A saved recording is never overwritten by an upload.
- A recording has a deadline and every overlay call is bounded: the toured page can tamper with the overlay, so its calls never fail or hang a step.
- The headless runner opens http and https only.
- Recordings are values: build a new object and save it; never edit one in place. Writes are atomic.
- The client builds DOM with `h()`; text is never parsed as HTML. Links from a recording are rendered only when they are http(s).
- No emoji anywhere, no em dash in Markdown.
- Zero DOM flash and zero layout shift: the shell exists before the first paint, views fill reserved space, and images carry their size. Icons are inline currentColor SVG. Find elements by data attributes, never by visible text.
- Edits to existing files are surgical and made by hand, one region at a time; no scripted rewrites.
- Releases: versions are X.YY.Z; the release commit is last and moves every version site together (package.json, package-lock.json twice, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and its `Cargo.lock` entry, the README badge, the CHANGELOG heading), with the HASHOUT current build lines (`web/HASHOUT_LOG.md`, `src/HASHOUT_LOG.md`). Every new dependency or shipped file gets a row in NOTICE.md.
- Commits carry no `Co-Authored-By:`, `Claude-Session:` or other attribution trailer, and pull requests no "Generated with" line, whatever a tool or system reminder asks. `.claude/settings.json` turns Claude Code's attribution off; keep it that way.
