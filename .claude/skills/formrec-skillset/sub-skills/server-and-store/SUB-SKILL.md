---
name: server-and-store
description: Changes to FormRec's formats, code anchors, headless runner, store and loopback HTTP API. Use for src/model, src/anchors, src/runner, src/store, src/server, src/app.ts and src/cli.ts, a new route or format field, anchor resolution, the token, ranged media, uploads, or the recording deadline.
---

# server-and-store

## Formats (src/model)

Zod schemas are the contract between agents, the client and the store: `walkthrough.ts` (what an agent writes), `recording.ts` (what is saved; `source` person or agent, `mode`, tracks, chapters with resolved anchors and their status enum), `person.ts` (a person's recording, marks become chapters), `session.ts` (a take in progress), `anchor-text.ts` (`src/app.ts:42`, `:10-30`, `#symbol`). `parseWalkthrough` returns readable `path: reason` errors; keep them readable, they are what an agent fixes from. The format key `"formrec": 1` changes only with a migration.

## Anchors (src/anchors)

`codebase.ts` decides the allowed roots (`--codebase`, `FORMREC_CODEBASES`, else the cwd unless it is home or `/`) and `confineRoot` resolves real paths before comparing. `resolve.ts` resolves one anchor to a status, never throwing for a bad anchor, and refuses `looksSecret` names. `git.ts` gives the head commit and forge links. A new status is a schema change (recording.ts) and a guide change.

## Runner (src/runner)

`headless.ts` launches Chromium with video recording, runs steps under `RUN_DEADLINE_MS` (15 minutes) and saves through the library. `overlay.ts` is injected into the toured page: every call is bounded and may fail without failing the step. `locate.ts` maps targets to locators (role and name, text, selector) and sets the reading time from the caption. Only http and https are opened.

## Store (src/store)

`config.ts` reads FORMREC_* (the host is always loopback). `library.ts` keeps one folder per recording, writes atomically, 0700 and 0600, and lists newest first, skipping unreadable folders. `sessions.ts` appends chunks in order with one writer per track.

## Server (src/server, src/app.ts)

`http.ts` lists every route in its header comment: keep it current. Host header check (loopback names only), token on every `/api` route (`token.ts`, constant time), no cookies. `files.ts` serves ranged media and caps uploads (`UPLOAD_LIMIT`). Files are served only by fixed patterns (`MEDIA`, `CLIENT_FILE`, `DEMO_FILE` with `DEMO_IDS`). `app.ts` assembles the server, `studio-routes.ts` and the guest listener.

## CLI (src/cli.ts)

`serve`, `record`, `validate`, `list`, `url`, `mcp`, `version`. The handlers it calls for record, validate and list are the MCP handlers (`src/mcp/tools.ts`), so the two surfaces return the same JSON.

## Tests

anchors, hardening (symlinks, secrets, host names), headless (real recordings), http, demos, captions-library, sessions, walkthrough, cli-bits.
