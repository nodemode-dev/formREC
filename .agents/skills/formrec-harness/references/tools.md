# FormRec MCP tools

Generated from the FormRec MCP server by `node scripts/agents.mjs sync`; do not edit by hand.

## Contents

- The tool table, below
- Parameters, one heading per tool
- The demos, as formrec_demos returns them
- Command line equivalents

## Tools

| Tool | Changes anything | What it does |
| --- | --- | --- |
| `formrec_demos` | no | The demos that ship with FormRec: id, title, what each shows, its chapters, and the player link (`#/demo/<id>` on the running server) to point a person at. |
| `formrec_get` | no | One recording: chapters with timestamps, captions, UI anchors and resolved code (path, line, snippet, commit, link). |
| `formrec_guide` | no | How to write a recording walkthrough. Read this first. |
| `formrec_list` | no | The saved recordings, newest first. |
| `formrec_record` | yes, saves a recording | Record a walkthrough in a headless browser and save it as a recording: video, captions, chapters linked to UI and code. |
| `formrec_validate` | no | Check a walkthrough and resolve its code anchors without recording. Fix every problem before formrec_record. |

## Parameters

### formrec_demos

No parameters.

### formrec_get

- `id`: string. recording id from formrec_list or formrec_record

### formrec_guide

No parameters.

### formrec_list

No parameters.

### formrec_record

- `walkthrough` (optional): object. the walkthrough object (see formrec_guide)
- `file` (optional): string. or a path to a walkthrough JSON file
- `headed` (optional): boolean. show the browser window while recording
- `baseUrl` (optional): string. override the walkthrough's baseUrl, for example a dev server's port

### formrec_validate

- `walkthrough` (optional): object. the walkthrough object (see formrec_guide)
- `file` (optional): string. or a path to a walkthrough JSON file

## Demos

Open one at `<player base>#/demo/<id>` while FormRec runs (`formrec_demos` returns the full link with the run's token).

| Id | Title | Kind | Chapters | Point a person at it for |
| --- | --- | --- | --- | --- |
| `self-tour` | A tour of FormRec | walkthrough | Home, The library, The studio, Marks carry code, A mark with code, Guests on this network, Made by an agent, The player | someone who wants to see what an agent-made walkthrough looks like, or how chapters carry code anchors |
| `studio-guest` | A studio take with a guest | studio | Mara opens the show, Ada answers | someone who wants to record a podcast or interview, or to see what guests and a track per source give them |

## Command line equivalents

`node dist/src/cli.js validate FILE`, `record FILE [--base-url URL] [--headed]`, `list`, `url` (the player base with the token), `serve [--codebase DIR] [--repo-url URL] [--open]`. Output is the same JSON the tools return. The guide and the demos are MCP only.
