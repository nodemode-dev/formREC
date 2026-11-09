# froom

Walkthrough videos of a UI, recorded by a person or made by an agent, with every step linked to the screen it shows and the code behind it. The form family's take on a screen-recorded walkthrough.

- **Record as a person.** Share a screen and a microphone in the browser, talk, and press M at each step. Each mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`).
- **Made by an agent, no person.** An agent reads the code and the UI, writes a walkthrough (JSON), and froom plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. It runs over MCP.
- **Linked to code.** When froom has the codebase, every chapter carries its code anchors resolved at the checked-out commit: path, line range, a snippet, a forge link and an editor link. Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a walkthrough that went stale is visible.

## Use it

```sh
npm ci && npx playwright install chromium && npm run build
node dist/src/cli.js serve --codebase /path/to/repo --repo-url https://github.com/org/repo --open
```

The page opens at `http://127.0.0.1:8770/?token=...`. Library, Record and the player are there.

Make one without a person:

```sh
node dist/src/cli.js validate examples/froom-self-tour.json
node dist/src/cli.js record examples/froom-self-tour.json --base-url "$(node dist/src/cli.js url)"
```

That example tours froom's own UI with anchors into this repo (run `serve` first).

## MCP

```json
{ "mcpServers": { "froom": { "command": "node", "args": ["/path/to/froom/dist/src/cli.js", "mcp", "--codebase", "/path/to/your/repo"] } } }
```

Code anchors are read only inside the codebases froom was given (`--codebase`, `FROOM_CODEBASES`, else the folder it started in, unless that is your home folder or `/`); a walkthrough naming any other root is refused, and secret-looking files (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) are never shown.

Tools: `froom_guide` (the walkthrough format; read it first), `froom_validate` (checks steps and resolves code anchors without recording), `froom_record` (records; `headed` shows the browser, `baseUrl` points at a dev server), `froom_list`, `froom_get` (chapters with timestamps, captions, UI anchors and resolved code).

## What it writes

`~/froom/frooms/<id>/` (or `FROOM_DATA`, folders 0700, files 0600): `froom.json`, `video.webm`, `captions.vtt`, `chapters.vtt` and, for agent-made frooms, `walkthrough.json`. The video and the tracks open in formcut for editing.

## Settings

| Variable | Default | |
|---|---|---|
| `FROOM_DATA` | `~/froom` | library and token |
| `FROOM_PORT` | `8770` | loopback only |
| `FROOM_TOKEN` | made once in `<data>/token` (0600) | the API's session token |
| `FROOM_CODEBASES` | `--codebase`, else the current folder (none when that is your home folder or `/`) | folders code anchors may be read from (path-list) |

## Develop

`npm run check` type-checks the server and the client; `npm test` runs the suite (unit, server, MCP and real headless recordings); `npm run coverage` adds coverage. See `CLAUDE.md` for the rules and `docs/DESIGN.md` for where froom is going.

## Licence

Apache-2.0, the family default, pending the owner's decision.
