---
name: mcp-and-agents
description: Changes to FormRec's MCP server and its agent kit. Use for src/mcp (tools.ts handlers, server.ts registration, guide.ts, demos.ts), adding or changing a formrec_* tool, the guide agents read first, .mcp.json, .codex/config.toml, .cursor/mcp.json, AGENTS.md, the formrec-harness and formrec-skillset skills, the .agents/skills mirror, and scripts/agents.mjs install, status and sync --check.
---

# mcp-and-agents

## The server

- `tools.ts`: handlers that take `ToolDeps` (library, allowed roots, player base, an injectable `record`, `demosDir`) and return plain JSON or throw a readable message. They are shared with the CLI, so both surfaces answer the same.
- `server.ts`: registers each tool with a description, a zod input schema and, for read-only tools, `readOnlyHint`. `reply` turns a value or a thrown error into a text result (`isError` on errors).
- `guide.ts`: `formrec_guide`'s text, what an agent reads first; it embeds `demosGuide()` from `demos.ts`.
- `demos.ts`: the demos as an agent sees them (`DEMOS`: id, title, kind, shows, pointAt) and `formrec_demos`, which adds chapters, duration and tracks from each demo's `recording.json` (fixed ids, one fixed file name) and the player link `<playerBase>#/demo/<id>`.

Tools: `formrec_guide`, `formrec_validate`, `formrec_record`, `formrec_list`, `formrec_get`, `formrec_demos`. Walkthrough files go through `loadWalkthrough`: inside the allowed roots, regular files, 1 MB at most, no secret names, never echoing a parser message (it quotes the file).

## Adding or changing a tool

1. Handler in `tools.ts` (or its own module), testable without a transport.
2. Registration in `server.ts`; never rename or change an existing tool's inputs without a migration note.
3. tests/mcp.test.ts: the tool list, a call through the in-memory transport, the error path.
4. The guide if agents need to know when to call it; the harness skill's routing and sub-skill.
5. `npm run build && node scripts/agents.mjs sync`, and commit the regenerated `references/tools.md` and `.agents/skills`.

## The agent kit

- `.mcp.json` (Claude Code), `.codex/config.toml` (Codex), `.cursor/mcp.json` (Cursor): this checkout's `node dist/src/cli.js mcp --codebase <checkout>`.
- `scripts/agents.mjs sync [--check]`: starts the built server over stdio with a throwaway `FORMREC_DATA`, reads `tools/list` and `formrec_demos`, writes `.claude/skills/formrec-harness/references/tools.md`, and mirrors `.claude/skills/formrec-*` to `.agents/skills/`. `--check` writes nothing and exits 1 on drift; CI runs it (`.github/workflows/agents.yml`).
- `scripts/agents.mjs install [--dry-run] [--codebase DIR] [claude|codex|cursor|desktop]`: user-account setup, with backups of changed configs. `status`: clients found, build present, sync check.
- Never edit `references/tools.md` or `.agents/skills` by hand: edit `.claude/skills` and sync.

tests/agents.test.ts covers the reference, drift detection and the install writers in a temporary home.
