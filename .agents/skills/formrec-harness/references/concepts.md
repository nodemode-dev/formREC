# FormRec concepts

## Contents

- The walkthrough format
- Actions and targets
- Code anchors and their statuses
- Recordings and their files
- Variables
- Errors and what they mean

## The walkthrough format

A website, with no code (the common case):

```json
{
  "formrec": 1,
  "title": "Find a train on the timetable",
  "baseUrl": "https://example.com",
  "steps": [
    { "id": "home", "title": "Home", "say": "Start on the home page.", "action": { "kind": "goto", "url": "/" } },
    { "id": "search", "title": "Search", "say": "Type the station.", "action": { "kind": "fill", "target": { "role": "searchbox" }, "value": "Leeds" } }
  ]
}
```

An app whose code you have, with code anchors:

```json
{
  "formrec": 1,
  "title": "Sign in and create a project",
  "summary": "what the viewer will learn (optional)",
  "baseUrl": "http://localhost:5173",
  "viewport": { "width": 1280, "height": 800 },
  "codebase": { "root": "/abs/path/to/repo", "repoUrl": "https://github.com/org/repo" },
  "steps": [
    {
      "id": "open-home",
      "title": "The home page",
      "say": "Everything starts on the home page.",
      "action": { "kind": "goto", "url": "/" },
      "ui": { "route": "/", "label": "Home" },
      "code": [{ "path": "src/routes/home.tsx", "symbol": "HomePage" }]
    }
  ]
}
```

| Field | Rule |
| --- | --- |
| `formrec` | always `1` |
| `title` | 1 to 200 characters |
| `summary` | up to 4000 characters |
| `baseUrl` | a URL; relative `goto` urls resolve against it; `formrec_record`'s `baseUrl` overrides it |
| `viewport` | width 320 to 3840, height 240 to 2160; default 1280 by 800 |
| `codebase.root` | an absolute path inside a root the operator gave; `repoUrl` makes forge links |
| `steps` | 1 to 200 |
| `steps[].id` | lower case letters, digits and dashes, starting with a letter or digit, at most 64, unique |
| `steps[].title` | 1 to 120 characters; it becomes the chapter title |
| `steps[].say` | up to 2000 characters; the caption, held long enough to read |
| `steps[].holdMs` | 0 to 60000, holds the step longer than its reading time |
| `steps[].code` | up to 20 anchors |

## Actions and targets

| Action | Fields |
| --- | --- |
| `goto` | `url` (empty opens `baseUrl`) |
| `click`, `hover`, `scroll` | `target` |
| `fill` | `target`, `value` |
| `press` | `key` (Playwright names: `Enter`, `Escape`, `Control+K`), `target` optional |
| `wait` | `ms`, 0 to 60000 |

A target is `{ "role": "button", "name": "New Project" }` (best: survives restyling), `{ "text": "New Project" }`, or `{ "selector": "[data-action=new]" }`. A target needs at least a role, a text or a selector. `highlight` takes a target and rings it without acting.

## Code anchors and their statuses

`{ "path": "src/app.ts", "line": 10, "endLine": 30, "symbol": "handleSave", "note": "why it matters" }`. The path is relative to `codebase.root`. With a symbol and no line, FormRec finds the definition. `endLine` needs a `line` and must not come before it.

| Status | Means | Fix |
| --- | --- | --- |
| `ok` | resolved: line range, snippet, commit, link | nothing |
| `missing-file` | no such file under the root | correct the path (relative to the root, not the cwd) |
| `line-out-of-range` | the file is shorter than the line | read the file again; the code moved |
| `symbol-not-found` | no definition of the symbol was found | use the exact declared name, or give a line |
| `outside-root` | the path escapes the root, also through a symlink | anchor only files inside the codebase |
| `refused` | a secret-looking file (`.env`, keys, credentials, `.git/`, `.ssh/`, `.aws/`) | leave it out; it is never shown |
| `no-codebase` | the step has code anchors but the walkthrough has no `codebase` | normal for a website: drop the anchors; add `codebase.root` only when you have the code |

## Recordings and their files

`~/formrec/recordings/<id>/` (or `FORMREC_DATA`), folders 0700, files 0600:

- `recording.json`: id, title, source (`agent` or `person`), mode (`walkthrough`, `screen`, `camera`, `audio`), duration, chapters (step id, title, say, start and end, UI anchor, resolved code, error), tracks with offsets for studio takes.
- `video.webm` for walkthroughs, `track-<id>.webm` per source for studio takes.
- `captions.vtt`, `chapters.vtt`; `walkthrough.json` for agent-made recordings.

The player opens a recording at `<player base>#/f/<id>` and a demo at `<player base>#/demo/<id>`. A link a tool returns for a recording is `<origin>/?player=<key>#/f/<id>`: the key opens that recording's player and nothing else, and Settings, Agents, Player links, Rotate (or `formrec url --rotate-player-links`) stops every link given so far. `formrec url` prints the app's own address with the run's token, for the person at the computer.

## Variables

| Variable | Default | What it does |
| --- | --- | --- |
| `FORMREC_DATA` | `~/formrec` | library and token |
| `FORMREC_PORT` | `8770` | the loopback server (and the player links) |
| `FORMREC_TOKEN` | made once in `<data>/token` | the API's token |
| `FORMREC_CODEBASES` | `--codebase`, else the folder the server started in (none for the home folder or `/`) | roots code anchors and walkthrough files may be read from (path list) |
| `FORMREC_FFMPEG` | `ffmpeg` on the PATH | gives tracks a seek index when present |
| `FORMCUT_ENGINE` | FormCut's engine.json | the FormCut a recording is handed to |

## Errors and what they mean

| Message | Means |
| --- | --- |
| `the walkthrough is not valid:` and a list | the JSON does not match the format; each line is a path and a reason |
| `pass a walkthrough object or a file path` | neither `walkthrough` nor `file` was given |
| `... is outside the codebases` | a `file` or `codebase.root` is not inside an allowed root |
| `cannot read FILE: ENOENT` | no such walkthrough file |
| `FILE is not JSON` | the file does not parse (its contents are never echoed) |
| `larger than 1048576 bytes` | walkthrough files are capped at 1 MB |
| `the recording ran past its deadline` | a whole recording is bounded at 15 minutes |
| `no recording ID` | the id is not in the library; take ids from `formrec_list` |
