# Agents and MCP

FormREC is built for agents. Its MCP server offers the core `formrec_*` tools, every feature's tools, background jobs, and, while a window is open, the window's whole command registry, so an agent can do anything a person can, asking the person before it deletes, publishes or turns on a camera, microphone or screen. The README counts 129 MCP tools at v0.10.0; the live list is generated into the harness skill.

## Layout

| Path | What lives there |
| --- | --- |
| `src/mcp/server.ts` | `buildServer`: one builder for stdio, HTTP and the relay's bridge |
| `src/mcp/tools.ts` | the core tools' handlers, testable without a transport |
| `src/mcp/http.ts` | Streamable HTTP: `/mcp` in the app, `formrec mcp --http` on 8775 |
| `src/mcp/token.ts` | the MCP token (kept in the data folder) |
| `src/mcp/consent.ts` | asking the person in the window before a change |
| `src/mcp/scope.ts` | what a server may offer from each tool's annotations (the owner's bridge choice) |
| `src/mcp/jobs.ts` | any tool as a background job |
| `src/mcp/guide.ts`, `src/mcp/demos.ts` | `formrec_guide`; `formrec_demos` |
| `src/mcp/player-links.ts`, `src/mcp/reply.ts`, `src/mcp/schemas.ts` | player links in answers; the shared reply shape; output schemas |
| `src/window/bridge.ts`, `src/window/tools.ts` | the `/api/window/*` routes and the event stream the window keeps open; `formrec_window_commands` and `formrec_window_command_run` |
| `web/src/agent-bridge.ts`, `web/src/agent-commands.ts` | the window's end: every page, menu row, recording action, player control and preference as a command with typed params and a risk |
| `src/agents/` | `formrec agents install`, `status`, `sync`: per-client text and state, the install writers |
| `agents/manifest.json` | what the app offers agents: its MCP tools and how they start (written by `agents sync`) |
| `scripts/agents.mjs` | the agent kit from a checkout (`npm run agents`) |
| `src/dock/` | the agent dock's server side: terminals (the @lydell/node-pty package), the program finder, the socket |
| `.claude/skills/formrec-harness/`, `.claude/skills/formrec-skillset/` | the two skills (mirrored in `.agents/skills/`, each with `EVALS.json`) |
| `.claude-plugin/` | the Claude Code plugin and marketplace entries |
| `.mcp.json`, `.codex/config.toml`, `.cursor/mcp.json`, `.cursor/rules/formrec.mdc` | the checkout's own entries |

## Core tools

| Tool | What it does |
| --- | --- |
| `formrec_guide` | the walkthrough format with a website and an app example; read it first |
| `formrec_validate` | checks the steps and anchors without recording |
| `formrec_record` | records any http(s) site headless; progress per step, cancellable, `maxMinutes`, `baseUrl`, `headed` |
| `formrec_list`, `formrec_get` | recordings; one recording with chapters, captions, tracks, anchors, files and the player link |
| `formrec_rename`, `formrec_delete` | a new title or summary; removal (destructive; `confirm` repeats the id) |
| `formrec_open_in_formcut` | hand a recording to FormCut |
| `formrec_demos` | the demos with a player link each |
| `formrec_window_commands`, `formrec_window_command_run` | the open window's commands, and running one there |
| `formrec_job_start`, `formrec_job_status`, `formrec_job_cancel` | background jobs |

Feature tools (editing, transcripts, sharing, comments, folders and more) are listed from the live server in `.claude/skills/formrec-harness/references/feature-tools.md`.

## Transports

| Transport | How |
| --- | --- |
| stdio | `formrec run mcp` (`./formrec run mcp` in a checkout), or the installed app's `formrec-desktop run mcp`; `mcp` and `--mcp` mean the same. `run mcp --check` prints one line with the version and the number of tools |
| HTTP in the app | `/mcp` with the MCP token as a bearer (Preferences, Agents, Over HTTP) |
| HTTP on its own | `formrec mcp --http` on 127.0.0.1:8775 |
| Through the relay | the relay's `/mcp` with OAuth 2.1 and PKCE; `/mcp/bridge` to this computer when the owner turns it on |

## Connecting each program

| Program | How |
| --- | --- |
| Claude Code | `.mcp.json` in a checkout; `formrec agents install`; Preferences, Agents, Connect; or the plugin (`/plugin marketplace add nodemode-dev/formREC`, `/plugin install formrec@formrec`) |
| Codex | `.codex/config.toml`; `formrec agents install`; Preferences, Agents |
| Cursor | `.cursor/mcp.json`; `formrec agents install`; Preferences, Agents |
| Claude Desktop, VS Code | `formrec agents install desktop` or `vscode`; Preferences, Agents |
| Grok Build | a dock tab, given FormREC's tools through a private `.mcp.json` in the tab's own folder, removed when the tab closes |
| Antigravity, OpenCode | dock tabs |
| Ollama | a dock tab with the model chosen in Preferences, AI, or the provider when only its server answers |

`formrec agents install --dry-run` shows what it would change; `formrec agents status` says what is connected. Agents installed this way register the installed app's `formrec-desktop mcp` when the app is on this computer, else the checkout's Node.

## The dock

View, Agent Dock (Ctrl+J): a shell, Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode and Ollama tabs, and Ask your recordings as the Chat tab. A missing program has an Install button that runs the maker's own installer in a tab. On Android the dock starts Claude Code, Codex, OpenCode and Grok Build in Termux ([[Android]]).

## The contract

1. An outside agent's change waits for the person in the window, per call and per tool (Deny, Allow once, Always), refused after 90 seconds and at once with no window. Reading is never asked about.
2. Deleting, publishing and turning on the camera, microphone or screen ask every time in the window, even for window commands.
3. No link an agent receives carries the run's token; a recording's link carries its player key, and Rotate revokes them all.
4. The bridge offers only what the owner chose and never returns the owner's token.
5. New tools carry a title, annotations and structured output. After any tool change, `npm run agents:sync`; CI's agents workflow runs `npm run agents:check`.

## Related

[[Architecture]] · [[Feature-Modules]] · [[Walkthrough-Recorder]] · [[Manual-Walkthroughs-and-Agents]]
