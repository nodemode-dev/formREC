---
name: formrec-skillset
description: Use for any change to FormREC's own code, the Form family's local recorder for any app, website or desktop. Covers the feature modules (src/features and web/src/features, their contract and registry), the Node 22 TypeScript server in src (formats, code anchors, the headless runner, the library and sessions store, studio finish, the guest listener, the FormCut hand-off, the loopback API and its token), the vanilla TypeScript client in web (the shell in index.html, tokens, Home, demos, library, studio, capture and upload, the call, the player), the MCP server in src/mcp and the agent kit (src/agents, formrec agents, Settings then Agents, client configs, the plugin, the skills and their sync), the Tauri shell in src-tauri, the demos, tests, CI and releases. Trigger on FormREC source files, a new feature, route, tool, view, format field or demo, a recording, upload or guest bug, port 8770 or 8771, HASHOUT_LOG, or npm run check and npm test. Not for making recordings with FormREC (use formrec-harness).
---

# formrec skillset

FormREC is a local Loom alternative for any app, website or desktop. A person records in the studio (any screen, window or app, camera and microphone, a track per source, uploaded as it records, guests on the local network who record themselves); an agent writes a walkthrough of any website and the headless runner records it, with chapters that can link to code when there is a codebase. Everything past the 0.3.0 core (editing, transcripts, sharing, comments, folders and more) is a feature module: `sub-skills/features/SUB-SKILL.md`. Node 22, TypeScript, no framework, no bundler.

## Shape of the project

```
formrec/
  src/            the server and CLI (dist/src/cli.js): model, anchors, runner, store, studio, guests, handoff, server, mcp
  web/            the client, compiled by tsc to dist/web, copied by scripts/copy-web.mjs; index.html holds the static shell
  demos/[id]/     the shipped demos (finished recordings), copied to dist/web/demos; remade by scripts/make-demos.mjs
  examples/       walkthroughs; formrec-self-tour.json tours FormREC's own UI
  src-tauri/      the Tauri 2 desktop shell (titlebar.rs: the own titlebar on Linux and Windows, macOS menu bar only)
  android/        FormREC for Android (0.15.0): the window in a WebView, a Kotlin engine, MediaProjection screen takes
  apps/android/   the older companion that sends a phone's screen to a computer (ai.nodemode.formrec.companion)
  scripts/        copy-web.mjs, make-demos.mjs, agents.mjs (the agent kit)
  tests/          vitest: unit, server, MCP, real headless recordings, the studio in Chromium with fake devices
  .claude/skills/ formrec-harness (using FormREC) and formrec-skillset (this); .agents/skills mirrors them
```

## Subsystem map

| Area | Files | Read first |
| --- | --- | --- |
| Formats | `src/model/walkthrough.ts`, `recording.ts`, `person.ts`, `session.ts`, `anchor-text.ts` | zod schemas are the contract; tests/walkthrough.test.ts, person.test.ts |
| Code anchors | `src/anchors/codebase.ts` (allowed roots, confineRoot), `resolve.ts` (symlinks, symbols, ranges, snippets, looksSecret), `git.ts` | anchors.test.ts, hardening.test.ts |
| Headless runner | `src/runner/headless.ts` (Playwright video, deadline), `overlay.ts` (cursor, ring, captions), `locate.ts` (targets, reading time) | headless.test.ts |
| Store | `src/store/config.ts` (FORMREC_*), `library.ts` (folder per recording, atomic writes), `sessions.ts` (tracks, ordered chunks, one writer per track) | sessions.test.ts, captions-library.test.ts |
| Studio | `src/studio/finish.ts` (offsets, main picture, chapters), `remux.ts` (FFmpeg seek index) | e2e-studio.test.ts |
| Guests | `src/guests/server.ts` (HTTPS listener, its only routes), `devices.ts` (pairing, device cookie), `room.ts` (presence, signalling), `tls.ts` | guests.test.ts |
| Hand-off | `src/handoff/formcut.ts` (FormCut engine JSON-RPC) | handoff.test.ts |
| Server | `src/app.ts`, `src/server/http.ts` (route list in its header, DEMO_IDS), `studio-routes.ts`, `token.ts`, `files.ts` | http.test.ts, demos.test.ts |
| Features | `src/features/types.ts` (the contract), `index.ts` (the list), `store.ts` (sidecars), `web/src/features/registry.ts` | each feature's tests/[id]-*.test.ts |
| MCP | `src/mcp/tools.ts` (handlers), `server.ts` (registration, `CORE_TOOLS`), `reply.ts` (the shared reply shape and annotation presets), `schemas.ts` (output schemas), `guide.ts`, `demos.ts` | mcp.test.ts, mcp-tools.test.ts |
| Agent kit | `src/agents/clients.ts` (launcher, per-client snippets, status, install writers), `sync.ts` (references, mirror, skill and plugin gates), `src/features/agents` (`/api/agents`) | agents.test.ts, agents-kit.test.ts |
| Client | `web/index.html`, `web/app.css`, `web/src/*.ts` | web-logic.test.ts, e2e-studio.test.ts |
| Desktop | `src-tauri/` (`titlebar.rs`, `menu.rs`), `web/src/titlebar.ts`, `web/src/menus.ts` (the one menu list), `web/src/prepaint.ts` (titlebar decided before the first paint) | src-tauri/HASHOUT_LOG.md |
| Providers | `src/features/ai/providers.ts` (the nine presets and your own, CONTRACTS C2), `src/store/form-secrets.ts` (keychain first, else the sealed file), `web/src/ai-settings.ts` | ai-engine.test.ts |
| Agent dock | `src/dock/programs.ts` (Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, Ollama), `web/src/dock-adapter.ts` (Android: Ask, Ollama by address, Termux agents) | `src/dock/index.ts` (the dock's routes) |
| Android | `android/app/src/main/java/ai/nodemode/formrec/` (`Engine.kt` the routes the window uses there, `RecordService.kt` and `ScreenEncoder.kt` the screen take, `FormSecrets.kt` and `SecretKey.kt` the keys, `Termux.kt` and `EngineProvider.kt` shared, copied unchanged), `web/src/android.ts`, `setup/build_android` | android/README.md, android/HASHOUT_LOG.md; compile with `cd android && ./gradlew --no-daemon :app:compileReleaseKotlin` |

## Routing

| If the work is about | Load |
| --- | --- |
| Anything unscoped, a feature that crosses server and client, planning | `sub-skills/skillset-director/SUB-SKILL.md` |
| A feature module: its routes, files, sidecars, MCP tools, player and library slots, settings section | `sub-skills/features/SUB-SKILL.md` |
| Formats, anchors, the runner, the store, the loopback API and its token | `sub-skills/server-and-store/SUB-SKILL.md` |
| The client: shell, tokens, views, the player, zero flash | `sub-skills/client/SUB-SKILL.md` |
| The studio, uploads, guests, pairing, the call, FormCut | `sub-skills/studio-and-guests/SUB-SKILL.md` |
| MCP tools, the guide, the demos tool, the agent kit and its sync | `sub-skills/mcp-and-agents/SUB-SKILL.md` |
| The Tauri desktop shell | `sub-skills/desktop-shell/SUB-SKILL.md` |
| Versions, CHANGELOG, NOTICE, HASHOUT logs, demos remake, CI, commits | `sub-skills/release/SUB-SKILL.md` |

## The rules (from CLAUDE.md, binding)

- **Loopback only.** The main server listens on 127.0.0.1 and answers only loopback host names (DNS rebinding). Every `/api` route needs the run's token (bearer, or `?token=` for media). It sets no cookies.
- **The guest listener is the one thing on the network.** HTTPS, on only while guests are on, serving the guest page and guest API only. A guest writes only its own tracks in the room's current session and signals only the host. Its only cookie is the paired device's (HttpOnly, Secure, SameSite=Strict).
- **Anchors and walkthroughs are untrusted.** A codebase root must sit inside a root the operator gave; never read outside it, through symlinks included; never show secret-looking files; never serve a file by a name the request chose (fixed lists: `MEDIA`, `DEMO_FILE`, `DEMO_IDS`).
- **Recordings are private** (0700 folders, 0600 files), **values** (build a new object, save atomically, never edit in place), and never overwritten by an upload.
- **Bounded runs.** A recording has a deadline; every overlay call is bounded because the toured page can tamper with it. The runner opens http and https only.
- **Client DOM by `h()`**, text never parsed as HTML, links rendered only when http(s).
- **Zero DOM flash, zero layout shift.** The shell is static before first paint, views fill reserved space, images carry their size. Every colour, size, radius, spacing and z-index is a token. Icons are inline currentColor SVG; the app mark images are the only raster. Find elements by data attributes, never by visible text.
- **Surgical edits by hand**, one region at a time; no scripted rewrites.
- **No emoji anywhere, no em dash in Markdown.**
- **Commits**: author and committer `nodemode-ai <mackin@nodemode.ai>` for nodemode-ai's own work; working for a contributor, the contributor's own name and GitHub email, and nobody else's commits are re-authored, re-signed, squashed or rebased. No attribution trailers, no "Generated with" in pull requests. `.claude/settings.json` keeps Claude Code's attribution off.

## Checks

`npm run check` (tsc for server and client), `npm test` (build, then vitest; needs `npx playwright install chromium`), `npm run coverage` (above 80%), `npm run agents:check` (the tool references and the mirror in step, the skills, EVALS.json and the plugin within the family's limits). CI runs them (`.github/workflows/ci.yml`, `agents.yml`).
