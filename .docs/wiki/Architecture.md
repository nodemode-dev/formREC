# Architecture

FormREC is one Node 22 server and one browser window. The server, on 127.0.0.1 only, owns the library, the sessions of a take, every feature's data and the MCP tools; the window draws views and sends the server what the person does. Around them: the guest listener (the one thing on the network, and only while guests are on), share servers that answer share routes only (the tunnel's and the relay's), a headless Chromium for agent walkthroughs, a Tauri shell that runs the server as a sidecar, and an Android app whose Kotlin engine answers the routes the Android window uses.

## The parts

| Part | Source | Responsibility |
| --- | --- | --- |
| Command line | `src/cli.ts`, `src/args.ts` | `formrec serve`, `record`, `check`, `rerecord`, `variants`, `login`, `validate`, `list`, `url`, `mcp`, `agents`, `relay`, `version` |
| Host | `src/serve.ts` | owns the port and switches workspaces live (closes the app completely and opens another profile on the same port) |
| App | `src/app.ts` | assembles the loopback server, the studio routes and the guest listener |
| Server | `src/server/` | the loopback API and the client: routes, token, ranged media, capped uploads, the window key, player links |
| Store | `src/store/` | config, the library (one folder per recording, atomic writes), sessions, the relay's sealed seam, the key store |
| Formats | `src/model/` | walkthroughs (zod), recordings, a person's recording, sessions, anchors typed as text |
| Studio | `src/studio/`, `src/guests/` | finishing a take, remux, Voice master, recovery; the HTTPS guest listener, pairing, WebRTC signalling |
| Recorder | `src/runner/`, `src/anchors/`, `src/wtdiff/`, `src/variants/` | the headless walkthrough recorder, code anchors, freshness, variants |
| Features | `src/features/`, `web/src/features/` | every Loom-class capability as a module on both sides ([[Feature-Modules]]) |
| MCP and the window bridge | `src/mcp/`, `src/window/` | the tools, the transports, consent, jobs; agents running the window's commands |
| Agent kit | `src/agents/`, `scripts/agents.mjs`, `.claude/skills/`, `.agents/skills/`, `.claude-plugin/` | connecting clients, the skills, the plugin |
| Agent dock | `src/dock/` | terminals with the @lydell/node-pty package, the program finder |
| Relay | `src/relay/`, `relay/` | FormREC as a public share server you deploy |
| Integrations | `src/apps/`, `apps/`, `src/mail/` | the twelve apps' server halves and products; the one mail sender |
| Hand-off | `src/handoff/formcut.ts` | opening a recording in FormCut over its engine's JSON-RPC |
| Shared code | `shared/` | pure modules both sides compile (avatar, effect layouts, annotation maths, keycast) |
| Window | `web/` | vanilla TypeScript, no framework, no bundler ([[Window]]) |
| Browser extension | `extension/` | tab recording with a Bug report mode |
| Desktop shell | `src-tauri/` | Tauri 2 around `formrec serve --desktop` run by a bundled Node ([[Desktop-Shell]]) |
| Android app | `android/` | Kotlin engine, MediaCodec screen takes, the WebView ([[Android]]) |

## Top-level folders

| Folder | What it is |
| --- | --- |
| `src/`, `shared/` | the server and the modules it shares with the window |
| `web/` | the window |
| `src-tauri/` | the desktop shell |
| `android/` | FormREC for Android |
| `apps/` | integration products and the older phone companions (`apps/android`, `apps/ios`) |
| `extension/` | the browser extension |
| `relay/` | the relay's deploy files (Dockerfile, Cloud Run, VPS) |
| `setup/` | release and staging scripts, notices, desktop and extension runs |
| `tools/` | the server's half of the launchers |
| `scripts/` | the agent kit, demo makers, the client build |
| `tests/` | the vitest suite |
| `docs/` | the API, relay, integrations, SDK and analytics references, Loom parity |
| `demos/`, `examples/`, `templates/` | the five bundled demos, example walkthroughs, 41 starting points |

## How a take flows

1. The Studio asks the browser for the sources and posts a new session to the server.
2. Each source records with MediaRecorder; every two seconds a chunk is posted to its track. `src/store/sessions.ts` appends chunks in order, one writer per track.
3. Guests on the network post their own tracks to the guest listener, into the same session.
4. Stop: `src/studio/finish.ts` turns the session into a recording (offsets, main picture, chapters from marks) and, with FFmpeg, `remux.ts` gives each track a seek index by stream copy.
5. The library writes `recording.json` atomically and emits `saved`; features react (auto transcription, notifications, team sync).
6. The window, notified, draws the new recording in the Library and the player.

## How an agent action flows

An agent calls a tool over stdio or HTTP. Reads answer at once. A change from outside the window goes through `src/mcp/consent.ts`: the open window asks the person (Deny, Allow once, Always), 90 seconds, refused at once with no window open. A window command (`formrec_window_command_run`) is passed to the open page through `src/window/bridge.ts` and run there as if clicked; the page redraws.

## Contract

- The main server listens on 127.0.0.1 and answers only loopback host names. Every loopback `/api` route needs the run's token; media take it as `?token=`.
- Recordings are values: build a new object and save it; never edit one in place, never overwrite a saved recording with an upload.
- A capability is a feature module; nothing outside it needs to know it exists.
- A new UI action is a command in `web/src/features/registry.ts`, so agents can run it too.

## Related

[[Server]] · [[Window]] · [[Feature-Modules]] · [[Agents-and-MCP]]
