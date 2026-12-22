---
name: session-and-connection
description: Connect FormREC's MCP server to Claude Code, Codex, Cursor, Claude Desktop or VS Code, and diagnose a connection that fails. Use for adding the server to a client, Settings then Agents in the app, the Claude Code plugin, FormPortal, the formrec tools not showing up, the server not starting, a missing build, outside-root refusals, and player links that do not open.
---

# session-and-connection

## Where the server comes from

One of, in this order of preference:

- **The installed app:** `formrec-desktop mcp` (macOS `/Applications/FormREC.app/Contents/MacOS/formrec-desktop`, Windows `%LOCALAPPDATA%\Programs\FormREC\formrec-desktop.exe`, Linux the AppImage or `/usr/bin/formrec-desktop`). It brings its own Node, so GUI clients started outside a shell find it. FormPortal registers this one for every client it connects.
- **The command line:** `formrec mcp` where the package is installed.
- **A checkout:** `node dist/src/cli.js mcp` after `npm ci && npm run build`.

`run mcp` means the same as `mcp` in all three, as in every Form app; `run mcp --check` prints one line with the version and the number of tools, and stops.

Transport: stdio. It needs no running FormREC to validate, record, list or get; player links open only while `formrec serve` or the desktop app runs, and are worked out on every call, so reopening the app breaks no link.

`--codebase DIR` is optional: it names the root code anchors and walkthrough files may be read from. Recording a website needs none. Without it, `FORMREC_CODEBASES` (a path list, for several), else the folder the server started in (none when that is the home folder or `/`).

## A checkout is already connected

Opened in a FormREC checkout, Claude Code reads `.mcp.json`, Codex `.codex/config.toml` and Cursor `.cursor/mcp.json` (with the rule in `.cursor/rules/formrec.mdc`); all three run `node dist/src/cli.js mcp --codebase` on the checkout. Build first (`npm run build`). The checkout is also a Claude Code plugin (`.claude-plugin/plugin.json`, with both skills and the server): `/plugin marketplace add [checkout or repository]` then `/plugin install formrec@formrec`.

## Set the clients up for the user account

- **In the app:** Settings, Agents. Each client has a row with the exact text to paste, a Copy button, a Connect button that writes it (with a backup), and whether it is connected.
- **From a terminal:** `formrec agents install` (from a checkout, `npm run agents -- install`) sets up Claude Code, Codex and Cursor; name some to choose (`claude`, `codex`, `cursor`, `desktop`, `vscode`), `--dry-run` prints what it would write, `--codebase DIR` fixes the root, `--node` registers this Node and build even when the app is installed. It backs up every config it changes and copies the skills to `~/.claude/skills` and `~/.agents/skills`. `formrec agents status` lists each client, whether it is here and whether it is connected (`--snippets` prints the text to paste).

By hand, with `CMD` and `ARGS` for what `formrec agents status --snippets` prints (the app's `formrec-desktop` with `mcp`, or the absolute Node with `dist/src/cli.js mcp`):

- **Claude Code:** `claude mcp add --scope user formrec -- CMD ARGS`, then `claude mcp list`.
- **Codex:** in `~/.codex/config.toml`, `[mcp_servers.formrec]` with `command`, `args` and `tool_timeout_sec = 1200` (a recording may take 15 minutes).
- **Cursor:** in `~/.cursor/mcp.json`, `mcpServers.formrec` with `command` and `args`.
- **Claude Desktop:** the same `mcpServers.formrec` entry in `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`, Linux `~/.config/Claude/`); add `"--codebase", "/abs/repo"` only for code anchors; restart it.
- **VS Code:** in the user `mcp.json` (macOS `~/Library/Application Support/Code/User/`, Windows `%APPDATA%\Code\User\`, Linux `~/.config/Code/User/`) or a workspace `.vscode/mcp.json`, `servers.formrec` with `"type": "stdio"`, `command` and `args`.

Without a `--codebase`, a user-account server reads anchors from the folder the client started it in, which for Claude Code, Codex and Cursor is the open project.

## When it does not work

1. **The tools do not show up.** `dist/src/cli.js` missing: run `npm run build`. Then run the command by hand; it waits silently on stdin when healthy. Node 22 or later is required (the app's binary needs none). A client that starts outside a shell may not find `node`: reconnect with `formrec agents install`, which writes absolute paths.
2. **Every anchor is `outside-root` or `no-codebase`.** The walkthrough's `codebase.root` is not inside a root the server was given. Restart the server with `--codebase` on that repo, or set `FORMREC_CODEBASES`. Do not move files into the root.
3. **A walkthrough `file` is refused.** Files are read only inside the roots, as regular files of at most 1 MB, never secret-looking names.
4. **Recording fails at once.** The headless browser is missing: `npx playwright install chromium` in the checkout.
5. **A player link does not open.** FormREC is not running (`formrec serve`), or it runs on another port (`FORMREC_PORT`) or data folder (`FORMREC_DATA`, which holds the token) than the MCP server.

## Gate

The client lists `formrec` as connected and `formrec_guide` returns the format.
