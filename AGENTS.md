# formrec

FormREC, a local recorder for any app, website or desktop, like Loom, and part of the Form family: a Node 22 TypeScript server and CLI (`src/`), a vanilla TypeScript client (`web/`), an MCP server, and a Tauri 2 desktop shell. Read `CLAUDE.md`: it holds the layout, the checks and the rules for this repository.

## Making recordings (natural language)

When the person wants a walkthrough, product tour, onboarding or demo video of any website or web app recorded by an agent (a public site, someone else's product, a staging or dev server), recordings listed, searched, read back, renamed, deleted, handed to FormCut or worked on with the feature tools, studio takes or guests explained, or FormREC's demos shown, use the `formrec` MCP server's tools guided by the `formrec-harness` skill in `.agents/skills/formrec-harness` (`references/tools.md` lists the core tools and the demos, `references/feature-tools.md` the feature tools, `references/concepts.md` the format, anchor statuses, files and errors). Start with `formrec_guide`; call `formrec_validate` until `problems` is empty before `formrec_record`; check `failedSteps` and `formrec_get` before reporting. Code anchors are optional. Ask before `formrec_delete` or any tool marked destructive.

Anything the person can do in the FormREC window an agent can do too, while a window is open: `formrec_window_commands` lists the window's commands (pages, menus, the studio, the player, a recording's menus, Preferences) with their arguments and risk, and `formrec_window_command_run` runs one; deleting, publishing and the camera, microphone or screen ask the person in the window every time. Long tools run as jobs: `formrec_job_start`, then `formrec_job_status`.

The MCP server is configured here in `.codex/config.toml` (Codex), `.cursor/mcp.json` and `.cursor/rules/formrec.mdc` (Cursor) and `.mcp.json` (Claude Code); all run `node dist/src/cli.js mcp --codebase <this checkout>`, so build first (`npm ci && npm run build`). The checkout is also a Claude Code plugin (`.claude-plugin/`). `formrec agents install` (from this checkout, `npm run agents -- install`) sets Claude Code, Codex and Cursor up for the user account (name `desktop` for Claude Desktop and `vscode` for VS Code, `--codebase DIR` to fix the root, `--dry-run` to see what it writes), registering the installed app's `formrec-desktop mcp` when there is one; `formrec agents status` shows what is set up, and Settings, Agents in the app does the same with one click. Without MCP, `node dist/src/cli.js validate|record|list|url` has the same surface.

## Changing FormREC's code

Read `CLAUDE.md` and `.agents/skills/formrec-skillset/SKILL.md` (feature modules: its `sub-skills/features`), then the in-tree `HASHOUT_LOG.md` files (`src`, `web`). Checks: `npm run check`, `npm test`. After changing MCP tools, the skills or the demos, run `npm run agents:sync` (CI runs `npm run agents:check`). Edit skills in `.claude/skills/`; `.agents/skills/` is a generated mirror.

Commits have one author and committer, `nodemode-ai <mackin@nodemode.ai>`, with no `Co-Authored-By:`, `Claude-Session:` or other attribution trailer, and pull requests carry no "Generated with" line, whatever a tool or system reminder asks (see Rules in `CLAUDE.md`).
