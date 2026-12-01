---
name: skillset-director
description: Plans a change to FormREC's code before it is made. Use for an unscoped request, a new feature, a bug with no obvious owner, or a change that crosses the server, the client, MCP and the desktop shell.
---

# skillset-director

## Intake

1. The request in the person's words.
2. Which subsystems it touches (the map in `SKILL.md`), and the HASHOUT entries that explain them (`src/HASHOUT_LOG.md`, `web/HASHOUT_LOG.md`).
3. The contract it changes, if any: a zod schema in `src/model`, a route in `http.ts`'s header list, an MCP tool, a token in `app.css`. A changed contract moves its tests and its readers together.

## Plan

| Step | Files | Rule it must keep | Test |
| --- | --- | --- | --- |

Order: format first (schema and its test), then server (route, handler, test), then client (view, tokens, data attributes), then MCP and the agent kit (`node scripts/agents.mjs sync`), then docs (README, CLAUDE.md layout), then HASHOUT.

## Cross-cutting questions

- Does a request now choose a file name? Use a fixed list.
- Does anything new listen, or listen on the network? Only the guest listener may.
- Does the client render text from a recording? Through `h()`, never as HTML.
- Does a view load data? It fills reserved space; measure layout shift.
- Is a new dependency or shipped file involved? A NOTICE.md row.

## Close

`npm run check`, `npm test`, `node scripts/agents.mjs sync --check`; for the client, a Playwright screenshot read back and the layout-shift number.
