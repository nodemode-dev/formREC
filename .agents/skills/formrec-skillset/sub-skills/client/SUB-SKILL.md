---
name: client
description: Changes to FormREC's web client. Use for web/index.html (the static family shell, title bar, File and Help menus, view tabs, status bar), web/app.css tokens, Home, the demos, the library, the player and track sync, the guest page, menus, or any flash, flicker or layout shift.
---

# client

## Shape

Vanilla TypeScript compiled by `tsc -p web/tsconfig.json` to `dist/web`, no framework, no bundler; `scripts/copy-web.mjs` copies `index.html`, `guest.html`, `app.css` and the demos. `app.ts` routes on the hash: `#/` Home, `#/library`, `#/record`, `#/f/<id>` the player, `#/demo/<id>` a demo.

| File | Owns |
| --- | --- |
| `index.html` | the shell, static before first paint |
| `app.css` | every token at the top, then the components |
| `menus.ts` | File and Help menus |
| `home.ts` | Start, Demos, recent recordings |
| `demos.ts` | the demo list (ids also in `src/server/http.ts` DEMO_IDS, the Help menu and `src/mcp/demos.ts`) |
| `library.ts` | the library view |
| `player.ts`, `sync.ts` | the player and `demoView`; tracks kept in step |
| `studio.ts`, `marks.ts`, `studio-guests.ts` | the studio (see studio-and-guests) |
| `capture.ts`, `uploader.ts`, `rtc.ts` | capture, chunked upload, the call |
| `guest.html`, `guest.ts` | the guest page |
| `api.ts`, `dom.ts` | the token-carrying API client; `h()` and helpers |

## Rules

- DOM through `h()`; text is never parsed as HTML; recording links only when http(s).
- Every colour, size, radius, spacing and z-index from a token in `app.css`; icons inline currentColor SVG; the app mark PNG or WebP at the size shown is the only raster.
- Zero flash, zero shift: the shell exists in `index.html`; a view replaces the content of its reserved region once, with its final size; images carry width and height. Measure with a Chromium layout-shift observer under 4x CPU throttling and report the number.
- Elements are found by data attributes (`data-route`, `data-cmd`, `data-menu`, `data-demo-open`), never by visible text, in code and in tests.

## A new demo

Add it to `web/src/demos.ts`, `DEMO_IDS`, the Help menu in `index.html`, and `src/mcp/demos.ts` (what it shows, who to point at it); make its folder under `demos/<id>/` (recording.json, media, poster.png, README.md, CREDITS.md) with `scripts/make-demos.mjs`; then `node scripts/agents.mjs sync`. tests/demos.test.ts and tests/mcp.test.ts hold the lists together.
