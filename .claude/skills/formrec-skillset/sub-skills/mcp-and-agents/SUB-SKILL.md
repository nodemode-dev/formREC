---
name: mcp-and-agents
description: Changes to FormRec's MCP server and its agent kit. Use for src/mcp (tools.ts handlers, server.ts registration and CORE_TOOLS, reply.ts, schemas.ts, guide.ts, demos.ts), adding or changing a formrec_* tool, annotations, output schemas, progress and cancellation, the guide agents read first, src/agents and formrec agents install, status and sync, Settings then Agents and /api/agents, .mcp.json, .codex/config.toml, .cursor, .claude-plugin, AGENTS.md, the skills, EVALS.json and the .agents/skills mirror.
---

# mcp-and-agents

## The server

- `tools.ts`: handlers that take `ToolDeps` (library, allowed roots, player base, an injectable `record` and `formcut`, `demosDir`) and return plain JSON or throw a readable message. They are shared with the CLI, so both surfaces answer the same.
- `server.ts`: registers the core tools (`CORE_TOOLS`, in order) with a `title`, a description, a zod input schema, an `outputSchema` and all four annotation hints, then each feature's `mcp()`. `formrec_record` turns the runner's `onStep` into `notifications/progress` when the request carries a `progressToken`, passes `extra.signal` so a cancelled request stops the browser, and maps `maxMinutes` to the deadline.
- `reply.ts`: `reply(work, { structured })`, `result`, `failure` and the presets `READ_ONLY`, `WRITES`, `UPDATES`, `DESTRUCTIVE`, `OPEN_WORLD`. Core and feature tools use it so every reply has one shape.
- `schemas.ts`: the output schemas; objects are not strict, so a field added later never fails an older client.
- `guide.ts`: `formrec_guide`'s text, what an agent reads first (any website first, code anchors optional); it embeds `demosGuide()` from `demos.ts`.
- `demos.ts`: the demos as an agent sees them and `formrec_demos`, with the player link `<playerBase>#/demo/<id>`.

Core tools: `formrec_guide`, `formrec_validate`, `formrec_record`, `formrec_list`, `formrec_get`, `formrec_rename`, `formrec_delete` (destructive, `confirm` repeats the id), `formrec_open_in_formcut`, `formrec_demos`. Feature tools come from `src/features/[id]/index.ts` (`sub-skills/features/SUB-SKILL.md`). Walkthrough files go through `loadWalkthrough`: inside the allowed roots, regular files, 1 MB at most, no secret names, never echoing a parser message (it quotes the file).

## Adding or changing a tool

1. Handler in `tools.ts` (or the feature's module), testable without a transport.
2. Registration with a title, truthful annotations and, for a result an agent reads fields from, an `outputSchema` with `reply(..., { structured: true })`. Never rename or change an existing tool's inputs without a migration note.
3. Tests: tests/mcp.test.ts and mcp-tools.test.ts check every core tool's title, hints and structured output.
4. The guide if agents need to know when to call it; the harness skill's routing.
5. `npm run agents:sync` (build, then sync), and commit the regenerated `references/tools.md`, `references/feature-tools.md` and `.agents/skills`.

## The agent kit (src/agents)

- `clients.ts`: what every client runs (`serverEntry`: the installed app's `formrec-desktop mcp` when `desktopBinary` finds it, else `process.execPath` with this build's `cli.js`, a codebase only when named), the text to paste per client (`snippet`: Claude Code, Codex, Cursor, Claude Desktop, VS Code), each one's state (`clientStatus`: found, connected, different, absent) and `installClient`, which backs up every file it changes.
- `sync.ts`: `readServer` starts the built server over stdio with a throwaway `FORMREC_DATA`; `toolsMarkdown` (core tools and demos) and `featureToolsMarkdown` (every other tool); `syncFiles` writes them and mirrors `.claude/skills` to `.agents/skills`; `skillProblems` holds the family's gates (name 64, description 1024, no tags, emoji or em dashes, 200 files, 30 MB, SKILL.md 500 lines, EVALS.json with three prompts each way) and `pluginProblems` checks `.claude-plugin`.
- `index.ts`: `runAgents`, behind `formrec agents install|status|sync`, `scripts/agents.mjs` (needs a build) and `npm run agents:sync` / `agents:check`.
- `src/features/agents`: `GET /api/agents` and `POST /api/agents/install` for Settings, Agents (`web/src/settings.ts`).
- `.mcp.json` (Claude Code), `.codex/config.toml` (Codex, `tool_timeout_sec` past the 15 minute record limit), `.cursor/mcp.json` and `.cursor/rules/formrec.mdc` (Cursor), `.claude-plugin/plugin.json` and `marketplace.json` (the Claude Code plugin).
- Never edit `references/tools.md`, `references/feature-tools.md` or `.agents/skills` by hand: edit `.claude/skills` and sync.

tests/agents.test.ts and agents-kit.test.ts cover the references, drift, the gates, the plugin and the install writers per client in a temporary home.
