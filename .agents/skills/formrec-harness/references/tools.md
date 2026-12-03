# FormREC MCP tools

Generated from the FormREC MCP server by `formrec agents sync` (`npm run agents:sync`); do not edit by hand.

## Contents

- The core tools, below (the feature tools are in feature-tools.md)
- Parameters and results, one heading per tool
- The demos, as formrec_demos returns them
- Command line equivalents

## Tools

| Tool | Title | Changes anything | What it does |
| --- | --- | --- | --- |
| `formrec_delete` | Delete a recording | yes, removes or overwrites | Delete a recording and every file in its folder (video, tracks, captions, feature files). It cannot be undone: ask the person first, and pass confirm with the id again. |
| `formrec_demos` | List the demos | no | The demos that ship with FormREC: id, title, what each shows, its chapters, and the player link (`#/demo/<id>` on the running server) to point a person at. |
| `formrec_get` | Read a recording | no | One recording: chapters with timestamps and captions, tracks, UI anchors and resolved code anchors (path, line, snippet, commit, link) when it has any, its files on disk and the player link. |
| `formrec_guide` | How to record with FormREC | no | How to write a walkthrough that records any website or web app (yours or anyone's), and what the other tools do. Read this first. |
| `formrec_list` | List recordings | no | The saved recordings, newest first: id, title, who made it (person or agent), mode, length, chapters and tracks. Filter with query (words in the title or summary) and source; cut with limit. |
| `formrec_open_in_formcut` | Open in FormCut | yes, reaches outside FormREC | Hand a recording to FormCut, the Form family video editor, as a new project with each track (or the video) on its own timeline track. Needs FormCut running on this computer; the error says so when it is not. |
| `formrec_record` | Record a walkthrough | yes, reaches outside FormREC | Play a walkthrough in a headless browser on any http(s) website or web app and save it as a recording: video, captions and chapters (with code anchors when the walkthrough names a codebase). Sends a progress notification per step when the request has a progressToken, stops when the request is cancelled (nothing is saved), and stops after maxMinutes. Check failedSteps before reporting. |
| `formrec_rename` | Rename a recording | yes | Set a recording's title and/or summary (what the library, the player and exports show). Nothing else changes. |
| `formrec_validate` | Check a walkthrough | no | Parse a walkthrough and resolve its optional code anchors without recording. problems lists every anchor that is not ok; fix them (or drop the anchors) before formrec_record. An invalid walkthrough is an error naming each bad field. |

## Parameters and results

### formrec_delete

- `id`: string. recording id from formrec_list or formrec_record
- `confirm`: string. the id again, to show the deletion is meant

Returns structured content: `deleted`.

### formrec_demos

No parameters.

Returns structured content: `note`, `demos`.

### formrec_get

- `id`: string. recording id from formrec_list or formrec_record

Returns structured content: `formrec`, `id`, `title`, `summary`, `source`, `owner`, `createdAt`, `updatedAt`, `version`, `mode`, `video`, `tracks`, `pauses`, `durationMs`, `viewport`, `codebase`, `chapters`, `keys`, `clipOf`, `variantOf`, `capture`, `files`, `player`.

### formrec_guide

No parameters.

### formrec_list

- `limit` (optional): integer. at most this many (default 100)
- `query` (optional): string. words that must all be in the title, summary or id
- `source` (optional): person|agent. only recordings a person made in the studio, or only agent walkthroughs

Returns structured content: `recordings`, `count`, `total`.

### formrec_open_in_formcut

- `id`: string. recording id from formrec_list or formrec_record

Returns structured content: `id`, `projectId`, `clips`.

### formrec_record

- `walkthrough` (optional): object. the walkthrough object (see formrec_guide)
- `file` (optional): string. or a path to a walkthrough JSON file inside the allowed folders
- `headed` (optional): boolean. show the browser window while recording
- `baseUrl` (optional): string. override the walkthrough's baseUrl, for example a dev server's port or a staging site
- `autoRedact` (optional): boolean. cover passwords, card fields and anything that looks like a key, token, card number or email on the page before it is recorded; default: the owner's setting, which is on
- `maxMinutes` (optional): number. stop and fail the recording after this many minutes (default and most 15)

Returns structured content: `id`, `title`, `durationMs`, `files`, `player`, `chapters`, `failedSteps`.

### formrec_rename

- `id`: string. recording id from formrec_list or formrec_record
- `title` (optional): string. the new title
- `summary` (optional): string. the new summary, empty to clear it

Returns structured content: `id`, `title`, `summary`, `changed`.

### formrec_validate

- `walkthrough` (optional): object. the walkthrough object (see formrec_guide)
- `file` (optional): string. or a path to a walkthrough JSON file inside the allowed folders

Returns structured content: `valid`, `title`, `steps`, `commit`, `problems`, `detail`.

## Demos

Open one at `<player base>#/demo/<id>` while FormREC runs (`formrec_demos` returns the full link; demos need no token).

| Id | Title | Kind | Chapters | Point a person at it for |
| --- | --- | --- | --- | --- |
| `formvis-walkthrough` | A FormVis walkthrough, narrated | studio | Meet FormVis, Generative Fill, Relight, Remove background, Your agent finishes it, Free and open source | someone who wants to record a narrated product walkthrough of an app, or to see a screen take with a presenter, chapters and comments |
| `formportal-walkthrough` | A FormPortal walkthrough, narrated | studio | Meet FormPortal, Install every app, Update, then go back, Files with history, Built for agents, Free and open source | someone recording an install or onboarding walkthrough, or who wants to see a narrated screen take with chapters |
| `self-tour` | A tour of FormREC | walkthrough | Home, The library, The studio, The Takes tab, Marks carry code, A mark with code, Guests on this network, Made by an agent, The player | someone who wants to see what an agent-made walkthrough looks like, or how chapters carry code anchors |
| `studio-guest` | A studio take with a guest | studio | Mara opens the show, Ada answers | someone who wants to record a podcast or interview, or to see what guests and a track per source give them |
| `podcast-episode` | A podcast episode with two speakers | studio | Welcome to Small Tracks, Why a track per voice, Levels before the take, Goodbye | someone planning a podcast or a two-person interview who wants to see the finished shape: tracks to edit apart and chapters to jump between |

## Command line equivalents

`formrec validate FILE`, `record FILE [--base-url URL] [--headed]`, `list`, `url` (the app's address with the run's token; `--rotate-player-links` stops every player link given so far), `serve [--codebase DIR] [--repo-url URL] [--open]`, `agents install|status|sync`. Output is the same JSON the tools return. The guide, the demos and the feature tools are MCP only.
