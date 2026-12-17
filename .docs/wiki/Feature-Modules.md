# Feature Modules

Every capability FormREC grew beyond the v0.3.0 core (editing, transcripts, sharing, comments, the library's folders, integrations and the rest) is a feature module, with a server half in `src/features/<id>/` and a client half in `web/src/features/<id>.ts`. The app assembles the server halves in `src/features/index.ts`; the client halves register themselves at load. Nothing else needs to know a feature exists.

## Layout

| Path | What lives there |
| --- | --- |
| `src/features/types.ts` | the server contract: `Feature`, `FeatureRoutes`, `FeatureEvents`, the context a feature is lent |
| `src/features/index.ts` | every feature, in the order their routes are tried and their tools registered |
| `src/features/store.ts` | per-recording feature data |
| `src/features/<id>/index.ts` | one feature's server half (`studio`, `effects`, `annotate`, `edit`, `transcripts`, `ai`, `share`, `engage`, `library`, `documents`, `workspace`, `integrations`, `mail`, `extension`, `desktop`, `agents`, `runner`, `phone`, `tunnel`, `relay`, `meetings`, `analytics`, `wtdiff`, `teamsync`, `zoom`, `interactive`, `live`, `objects`, `autozoom`, `keycast`, `redact`, `clips`, `voiceover`, `variants`, `sso`) |
| `web/src/features/registry.ts` | the client's extension points |
| `web/src/features/<id>.ts`, `web/src/<id>-*.ts`, `web/styles/<id>.css` | one feature's client half |
| `shared/` | pure modules both halves compile |

## The server contract

A feature exports one `Feature`. It may:

- answer `/api` routes behind the run's token (`routes`), in the same shape as `src/server/studio-routes.ts`;
- add per-recording files the media route may serve (`files`, a pattern checked against the bare file name);
- keep its own data, per recording in the recording's folder as `<featureId>.json`, or in its own folder in the data folder;
- start and stop background work with the app (`start`, `stop`), for example a listener on its own port;
- add MCP tools (`mcp`), registered next to the core `formrec_*` tools;
- react to library events (`saved`, `removed`) through `ctx.events`.

## The client contract

`web/src/features/registry.ts` holds registries the views draw from: `playerPanels`, `playerActions`, `playerControls`, `playerLayers`, `recordingActions`, `settingsSections`, `viewRoutes`, `studioPlugins` and `commands`. A feature registers into them at module load, so its slot is filled in the view's first frame. Settings sections sort by `order` after the built-in ones; studio plugins land in a Studio tools tab by `PLUGIN_TAB` in `web/src/studio.ts` or their own `data-studio-tab`.

## The contract

1. A feature's work stays inside `src/features/<id>/` and its client files. Adding to it never touches another feature.
2. `stop` ends everything `start` started: a workspace switch closes the app completely and opens another on the same port.
3. Build DOM with `h()`, reserve the space it needs, style with tokens under its own attribute, find elements by data attributes, release what it holds when the view's signal aborts.
4. Every new UI action is a command, so agents can run it through the window bridge.
5. New MCP tools carry a title, annotations (read only, destructive, open world) and structured output, and use `src/mcp/reply.ts`'s reply shape.
6. After adding or changing tools, `npm run agents:sync` regenerates the skill's tool references; CI's agents job checks them.
7. A new dependency or shipped file gets a `NOTICE.md` row and a line in `THIRD-PARTY-NOTICES.txt` (`npm run notices`).

## Gotchas

- Route order matters: a feature earlier in `src/features/index.ts` answers first.
- Demos are read only and most features stay out of them (`ctx.demo`).
- `src/features/sso/` is a module that `share` and `relay` use, not a feature of its own in `src/features/index.ts`.

## Related

[[Architecture]] · [[Server]] · [[Window]] · [[Agents-and-MCP]]
