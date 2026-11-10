---
name: walkthroughs
description: Write, validate, record and read back a FormRec walkthrough of any website or web app. Use for the walkthrough JSON, choosing targets and captions, fixing formrec_validate problems, optional code anchors, formrec_record and its baseUrl, headed and maxMinutes options, progress and cancelling, failed steps, and formrec_get's chapters with timestamps.
---

# walkthroughs

Any http(s) site can be recorded: a public website, a product someone else built, a marketing site, a signed-in web app (sign in with `fill` and `press` steps; never put a real password in a walkthrough the person did not give you), a staging server or a dev server.

## Look before writing

- The UI: open the site and note, per screen, the URL and the accessible role and name of each control you will touch. Role and name survive restyling; text survives less; selectors least.
- The code (only when you have it and the person wants chapters linked to it): per screen, the file and the exported symbol that draws it, and the handler behind the action. Prefer `symbol` to a line: lines move, a symbol is found again.

## Write

- `id`: short, lower case, dashed, unique (`open-settings`, `create-project`). It is the chapter's key in `formrec_get`.
- `title`: the chapter title, a noun phrase (`The settings dialog`).
- `say`: one or two sentences, present tense, what the viewer sees and why it matters. The step holds as long as it takes to read; add `holdMs` only for an animation or a load.
- One action per step. A step with no action is a pause on the current page with its caption; use `highlight` to point at something without clicking it.
- Begin with a `goto` (empty `url` opens `baseUrl`) so a recording never depends on where the last one ended.
- `ui`: the route (`#/library`, `/settings`) and a label; the player shows them per chapter.
- `code` (optional, with a `codebase`): 1 to 3 anchors per step, the ones a developer would open next. Leave it out for a website you do not have the code of.

`examples/formrec-self-tour.json` in a FormRec checkout is a complete, working walkthrough of FormRec's own UI.

## Validate until clean

`formrec_validate { walkthrough }` (or `{ file }`, a path inside an allowed root) parses the steps and resolves every anchor without recording.

- `isError` with `the walkthrough is not valid:` lists `path: reason` lines; fix each and validate again.
- `problems: []` is the gate. Each entry is `step: path status`; fix it with the table in `references/concepts.md`.
- `commit` is the checked-out commit the anchors resolved against; it is stored in the recording.

## Record

`formrec_record { walkthrough, baseUrl?, headed?, maxMinutes? }`:

- `baseUrl` replaces the walkthrough's, for another host or port (staging, production, a dev server); it must be a URL.
- `headed: true` shows the browser while recording (the person watching, or debugging a target).
- `maxMinutes` (at most 15, the default) stops and fails a run that takes longer.
- With a `progressToken` the client gets one progress notification per step ("step 2 of 5: Search") and one when it is saved. Cancelling the request stops the browser and saves nothing.
- The call returns when the video is saved: `id`, `durationMs`, `files` (folder, video, captions, chapters), `player`, the chapters with `code` as `path:line status`, and `failedSteps`, as text and as structured content.

A step fails when its target is not found or the page does not answer in time; the recording still saves, with the error on that chapter. Fix the target (look at the page again, prefer role and name) and record again.

## Read back

`formrec_list { query?, source?, limit? }` gives `recordings` newest first with source, mode, duration, chapter and track counts. `formrec_get { id }` gives the whole recording: chapters with `startMs` and `endMs`, captions, the UI anchor, and per anchor the path, line range, snippet, commit and link. Use it to answer "where in the video is X" with a timestamp, or to hand the chapters to someone writing docs.

## Gate

`problems` was empty before recording, `failedSteps` is empty after, and `formrec_get` returns the id.
