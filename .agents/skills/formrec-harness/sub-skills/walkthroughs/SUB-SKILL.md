---
name: walkthroughs
description: Write, validate, record and read back a FormRec walkthrough. Use for the walkthrough JSON, choosing targets and captions, fixing formrec_validate problems until every code anchor is ok, formrec_record and its baseUrl and headed options, failed steps, and formrec_get's chapters with timestamps and resolved code.
---

# walkthroughs

## Read before writing

- The UI: open the app (or read its templates) and note, per screen, the route and the accessible role and name of each control you will touch. Role and name survive restyling; text survives less; selectors least.
- The code: per screen, the file and the exported symbol that draws it, and the handler behind the action. Prefer `symbol` to a line: lines move, a symbol is found again.

## Write

- `id`: short, lower case, dashed, unique (`open-settings`, `create-project`). It is the chapter's key in `formrec_get`.
- `title`: the chapter title, a noun phrase (`The settings dialog`).
- `say`: one or two sentences, present tense, what the viewer sees and why it matters. The step holds as long as it takes to read; add `holdMs` only for an animation or a load.
- One action per step. A step with no action is a pause on the current page with its caption; use `highlight` to point at something without clicking it.
- Begin with a `goto` (empty `url` opens `baseUrl`) so a recording never depends on where the last one ended.
- `ui`: the route (`#/library`, `/settings`) and a label; the player shows them per chapter.
- `code`: 1 to 3 anchors per step, the ones a developer would open next.

`examples/formrec-self-tour.json` in a FormRec checkout is a complete, working walkthrough of FormRec's own UI.

## Validate until clean

`formrec_validate { walkthrough }` (or `{ file }`, a path inside an allowed root) parses the steps and resolves every anchor without recording.

- `isError` with `the walkthrough is not valid:` lists `path: reason` lines; fix each and validate again.
- `problems: []` is the gate. Each entry is `step: path status`; fix it with the table in `references/concepts.md`.
- `commit` is the checked-out commit the anchors resolved against; it is stored in the recording.

## Record

`formrec_record { walkthrough, baseUrl?, headed? }`:

- `baseUrl` replaces the walkthrough's, for a dev server on another port; it must be a URL.
- `headed: true` shows the browser while recording (the person watching, or debugging a target).
- The call returns when the video is saved: `id`, `durationMs`, `files` (folder, video, captions, chapters), `player`, the chapters with `code` as `path:line status`, and `failedSteps`.

A step fails when its target is not found or the page does not answer in time; the recording still saves, with the error on that chapter. Fix the target (look at the page again, prefer role and name) and record again.

## Read back

`formrec_list` gives ids newest first with source, duration and chapter count. `formrec_get { id }` gives the whole recording: chapters with `startMs` and `endMs`, captions, the UI anchor, and per anchor the path, line range, snippet, commit and link. Use it to answer "where in the video is X" with a timestamp, or to hand the chapters to someone writing docs.

## Gate

`problems` was empty before recording, `failedSteps` is empty after, and `formrec_get` returns the id.
