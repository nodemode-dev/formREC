---
name: features
description: Add or change one of FormRec's feature modules (editing, transcripts, AI, sharing, comments, the library's folders, documents, workspace, integrations, the extension, desktop, agents, the runner, the phone) through the feature contract in src/features/types.ts and the client registry in web/src/features/registry.ts. Use for a new feature, its /api routes, per-recording files, sidecar data, MCP tools, player panels, actions and layers, library card actions, settings sections, routes, studio plugins and commands.
---

# features

Everything FormRec grew past the 0.3.0 core is a feature module. A feature never edits shared files: the server and the client each read one list, and the feature registers what it adds.

## The server half: src/features/[id]/index.ts

Export `feature: Feature` (`src/features/types.ts`) and add one line to `src/features/index.ts` (the order there is the order routes are tried and tools registered). A feature may set:

| Field | What it does |
| --- | --- |
| `id` | lower case, the folder name and the first `/api` path segment it owns |
| `routes(ctx)` | answers `/api/[id]/...` behind the run's token; return true when it answered. `ctx` has the library, the data folder, the token, `events`, `port()`, `now()`, `webDir` and the codebase |
| `files` | a strict pattern of per-recording file names the media route may serve, for example `/^[id]-[a-z0-9-]{1,40}\.(png\|mp4)$/`; never a name the request chose |
| `start(ctx)` / `stop()` | background work with the app; anything on the network is its own listener with fixed routes and no token |
| `mcp(server, deps)` | MCP tools named `formrec_[something]`, with a title, a description an agent can act on, a zod input, and annotations set truthfully |
| `ctx.events` | `saved` and `removed` from the library; listeners must not throw |

Data: per recording in `[data]/recordings/[recording]/[id].json` through `readSidecar` / `writeSidecar` (`src/features/store.ts`, zod schema, atomic, 0600); per feature in `[data]/[id]/` through `readFeatureJson` / `writeFeatureJson`. Never change `recording.json`'s schema; save a changed recording as a new value with `library.save`.

## MCP tools in a feature

```ts
import { z } from 'zod'
import { reply, READ_ONLY, WRITES, DESTRUCTIVE, OPEN_WORLD } from '../../mcp/reply.js'

mcp(server, deps) {
  server.registerTool('formrec_transcript', {
    title: 'Read a transcript',
    description: 'The transcript of a recording, one line per cue with its start in ms.',
    inputSchema: { id: z.string() },
    outputSchema: { id: z.string(), cues: z.array(z.object({ startMs: z.number(), text: z.string() })) },
    annotations: READ_ONLY,
  }, ({ id }) => reply(() => readTranscript(deps.library, id), { structured: true }))
}
```

`reply` gives every tool the same shape: the JSON as text, `structuredContent` when `structured` is set (an object, matching `outputSchema`), and `isError` with the message only on a throw. Pick the annotation preset that is true: `READ_ONLY`, `WRITES` (adds), `UPDATES` (sets, idempotent), `DESTRUCTIVE` (removes or overwrites; also ask for a `confirm`), `OPEN_WORLD` (reaches another program, the network or a website). Long work takes `extra.signal` and sends `notifications/progress` when `extra._meta.progressToken` is set, like `formrec_record` in `src/mcp/server.ts`. A plain `registerTool` without `reply` still works.

After adding a tool: `npm run agents:sync`. It regenerates `formrec-harness/references/feature-tools.md` from the live server (every tool not in `CORE_TOOLS`), so the harness skill names your tool with its title, what it changes, its parameters and its results.

## The client half: web/src/features/[id].ts

Register at module load through `web/src/features/registry.ts`; the views read the registries when they are built, so what you add is in the first frame.

| Registry | Where it draws |
| --- | --- |
| `playerPanels` | a tab beside Chapters in the player |
| `playerActions` | a control in the player header (Share, Edit, Download) |
| `playerLayers` | over the picture (`place: 'stage'`) or under it (`'below'`) |
| `recordingActions` | library card menus and the player's More menu |
| `settingsSections` | a Settings tab and page, before About |
| `viewRoutes` | a view on its own hash route |
| `studioPlugins` | studio side panels, stream transforms (camera, screen, mic), stage overlays, take lifecycle |
| `commands` | menu and shortcut commands |

Each entry has an `id` and an `order`; `demo: true` shows it in the shipped demos too. Build with `h()`, reserve the space you fill, update text in place, find elements by data attributes, release what you hold when `ctx.signal` aborts. API calls send `Authorization: Bearer` with `token` from `../api.js`. Styles go in `web/styles/[id].css` (already linked from `index.html`), tokens only, scoped under your own data attribute.

## Gate

`npm run check`, `npm test` with your `tests/[id]-*.test.ts`, `npm run agents:check`, a screenshot read back and the layout-shift number for every view you draw in, and `docs/parity/[id].md` for the rows you own.
