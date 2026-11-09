# FormRec

A simple recording studio over the form family: walkthroughs, podcasts and corporate messages, recorded by a person or made by an agent. FormRec records; FormCut edits.

- **Studio.** Screen, camera and microphone, camera and microphone, or audio only. Every source is its own track, uploaded in two-second chunks while it records, so a closed tab loses at most one chunk. Pause and resume. Marks become chapters.
- **Guests on this network.** Turn on guests and a phone or computer on the same Wi-Fi opens the link, enters a six-digit code and joins the call. Each guest records their own camera and microphone at full quality and sends it as it goes; the call is only for talking (each guest hears everyone but themselves). Nothing leaves the network: HTTPS with a certificate this computer makes, no tunnel, no outside server.
- **Open in FormCut.** One button places every track on its own FormCut timeline track at the right offset.

- **Walkthroughs.** Record in the studio and press M at each step. Each mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`).
- **Made by an agent, no person.** An agent reads the code and the UI, writes a walkthrough (JSON), and formrec plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. It runs over MCP.
- **Linked to code.** When formrec has the codebase, every chapter carries its code anchors resolved at the checked-out commit: path, line range, a snippet, a forge link and an editor link. Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a walkthrough that went stale is visible.

## Use it

```sh
npm ci && npx playwright install chromium && npm run build
node dist/src/cli.js serve --codebase /path/to/repo --repo-url https://github.com/org/repo --open
```

The page opens at `http://127.0.0.1:8770/?token=...`. Library, Record and the player are there.

Make one without a person:

```sh
node dist/src/cli.js validate examples/formrec-self-tour.json
node dist/src/cli.js record examples/formrec-self-tour.json --base-url "$(node dist/src/cli.js url)"
```

That example tours formrec's own UI with anchors into this repo (run `serve` first).

## MCP

```json
{ "mcpServers": { "formrec": { "command": "node", "args": ["/path/to/formrec/dist/src/cli.js", "mcp", "--codebase", "/path/to/your/repo"] } } }
```

Code anchors are read only inside the codebases formrec was given (`--codebase`, `FORMREC_CODEBASES`, else the folder it started in, unless that is your home folder or `/`); a walkthrough naming any other root is refused, and secret-looking files (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) are never shown.

Tools: `formrec_guide` (the walkthrough format; read it first), `formrec_validate` (checks steps and resolves code anchors without recording), `formrec_record` (records; `headed` shows the browser, `baseUrl` points at a dev server), `formrec_list`, `formrec_get` (chapters with timestamps, captions, UI anchors and resolved code).

## What it writes

`~/formrec/recordings/<id>/` (or `FORMREC_DATA`, folders 0700, files 0600): `recording.json`, one `track-<id>.webm` per source (studio) or `video.webm` (walkthroughs), `captions.vtt`, `chapters.vtt`, `session.json` while recording and, for agent-made recordings, `walkthrough.json`. The video and the tracks open in formcut for editing.

## Settings

| Variable | Default | |
|---|---|---|
| `FORMREC_DATA` | `~/formrec` | library and token |
| `FORMREC_PORT` | `8770` | loopback only |
| `FORMREC_TOKEN` | made once in `<data>/token` (0600) | the API's session token |
| `FORMREC_FFMPEG` | `ffmpeg` on the PATH | used, when present, to give each track a seek index (stream copy, no re-encode) |
| `FORMCUT_ENGINE` | engine.json in FormCut's data folder | the FormCut to hand recordings to |
| `--guest-port` | `8771` | the guest listener, HTTPS on every interface, only while guests are on |
| `FORMREC_CODEBASES` | `--codebase`, else the current folder (none when that is your home folder or `/`) | folders code anchors may be read from (path-list) |

## Develop

`npm run check` type-checks the server and the client; `npm test` runs the suite (unit, server, MCP and real headless recordings); `npm run coverage` adds coverage. See `CLAUDE.md` for the rules and `docs/DESIGN.md` for where formrec is going.

## Licence

Apache-2.0, the family default, pending the owner's decision.
