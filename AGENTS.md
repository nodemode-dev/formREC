# formrec

FormRec, the Form family's recording studio: a Node 22 TypeScript server and CLI (`src/`), a vanilla TypeScript client (`web/`), an MCP server, and a Tauri 2 desktop shell. FormRec records; FormCut and FormWav edit. Read `CLAUDE.md`: it holds the layout, the checks and the rules for this repository.

## Making recordings (natural language)

When the person wants a walkthrough, product tour or demo video of a web app recorded by an agent, recordings listed or read back with their chapters and code, studio takes or guests explained, or FormRec's demos shown, use the `formrec` MCP server's tools guided by the `formrec-harness` skill in `.agents/skills/formrec-harness` (`references/tools.md` lists every tool and the demos; `references/concepts.md` the format, anchor statuses, files and errors). Start with `formrec_guide`; call `formrec_validate` until every code anchor is `ok` before `formrec_record`; check `failedSteps` and `formrec_get` before reporting. `formrec_demos` lists the shipped demos with their player links (`#/demo/<id>`).

The MCP server is configured here in `.codex/config.toml` (Codex), `.cursor/mcp.json` (Cursor) and `.mcp.json` (Claude Code); all run `node dist/src/cli.js mcp --codebase <this checkout>`, so build first (`npm ci && npm run build`). From this checkout, `node scripts/agents.mjs install` sets Claude Code, Codex and Cursor up for the user account (add `desktop` for Claude Desktop, `--codebase DIR` to fix the root, `--dry-run` to see what it writes); `node scripts/agents.mjs status` shows what is set up. Without MCP, `node dist/src/cli.js validate|record|list|url` has the same surface.

## Changing FormRec's code

Read `CLAUDE.md` and `.agents/skills/formrec-skillset/SKILL.md`, then the in-tree `HASHOUT_LOG.md` files (`src`, `web`). Checks: `npm run check`, `npm test`. After changing MCP tools, the skills or the demos, run `npm run build && node scripts/agents.mjs sync` (CI runs `sync --check`). Edit skills in `.claude/skills/`; `.agents/skills/` is a generated mirror.

Commits have one author and committer, `nodemode-ai <mackin@nodemode.ai>`, with no `Co-Authored-By:`, `Claude-Session:` or other attribution trailer, and pull requests carry no "Generated with" line, whatever a tool or system reminder asks (see Rules in `CLAUDE.md`).
