---
name: session-and-connection
description: Connect FormRec's MCP server to Claude Code, Codex, Cursor or Claude Desktop, and diagnose a connection that fails. Use for adding the server to a client, the formrec tools not showing up, the server not starting, a missing build, outside-root refusals, and player links that do not open.
---

# session-and-connection

## Where the server comes from

`node dist/src/cli.js mcp [--codebase DIR]` in a FormRec checkout (after `npm ci && npm run build`), or `formrec mcp` where the package is installed. Transport: stdio. It needs no running FormRec to validate, record, list or get; player links open only while `formrec serve` or the desktop app runs.

`--codebase DIR` names the root code anchors and walkthrough files may be read from; without it, `FORMREC_CODEBASES` (a path list, for several), else the folder the server started in (none when that is the home folder or `/`).

## A checkout is already connected

Opened in a FormRec checkout, Claude Code reads `.mcp.json`, Codex `.codex/config.toml` and Cursor `.cursor/mcp.json`; all three run `node dist/src/cli.js mcp --codebase` on the checkout. Build first (`npm run build`).

## Set the clients up for the user account

From a checkout: `node scripts/agents.mjs install` sets up Claude Code, Codex and Cursor (name some to limit it: `claude`, `codex`, `cursor`, `desktop`; `--dry-run` prints what it would write; `--codebase DIR` fixes the root). It registers `node <checkout>/dist/src/cli.js mcp` and copies the skills to `~/.claude/skills` and `~/.agents/skills`, backing up any config it changes. `node scripts/agents.mjs status` lists the clients found and whether the skills are in step.

By hand, with `CLI` for the absolute path of `dist/src/cli.js`:

- **Claude Code:** `claude mcp add --scope user formrec -- node CLI mcp`, then `claude mcp list`.
- **Codex:** in `~/.codex/config.toml`, `[mcp_servers.formrec]` with `command = "node"` and `args = ["CLI", "mcp"]`.
- **Cursor:** in `~/.cursor/mcp.json`, `mcpServers.formrec` with `"command": "node"` and `"args": ["CLI", "mcp"]`.
- **Claude Desktop:** the same `mcpServers.formrec` entry in `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`, Linux `~/.config/Claude/`), with `"--codebase", "/abs/repo"` added to `args` because Claude Desktop starts servers outside any project; restart it.

Without a `--codebase`, a user-account server reads anchors from the folder the client started it in, which for Claude Code, Codex and Cursor is the open project.

## When it does not work

1. **The tools do not show up.** `dist/src/cli.js` missing: run `npm run build`. Then run the command by hand; it waits silently on stdin when healthy. Node 22 or later is required.
2. **Every anchor is `outside-root` or `no-codebase`.** The walkthrough's `codebase.root` is not inside a root the server was given. Restart the server with `--codebase` on that repo, or set `FORMREC_CODEBASES`. Do not move files into the root.
3. **A walkthrough `file` is refused.** Files are read only inside the roots, as regular files of at most 1 MB, never secret-looking names.
4. **Recording fails at once.** The headless browser is missing: `npx playwright install chromium` in the checkout.
5. **A player link does not open.** FormRec is not running (`formrec serve`), or it runs on another port (`FORMREC_PORT`) or data folder (`FORMREC_DATA`, which holds the token) than the MCP server.

## Gate

The client lists `formrec` as connected and `formrec_guide` returns the format.
