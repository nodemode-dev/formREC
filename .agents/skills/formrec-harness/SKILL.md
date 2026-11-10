---
name: formrec-harness
description: Makes and finds recordings with FormRec, the Form family's recording studio, through its formrec MCP server or the formrec command line. Use whenever the person wants a walkthrough, product tour, demo video, onboarding video or explainer of a web app recorded by an agent with no person (a cursor, highlight ring and captions in a headless browser, every chapter linked to the UI and the code); wants a walkthrough written, checked until every code anchor is ok, recorded, listed or read back with its chapters, timestamps and code; asks about studio takes, podcasts, interviews or guests on the same Wi-Fi; wants to see or be shown FormRec's demos; wants FormRec connected to Claude Code, Codex, Cursor or Claude Desktop; or when formrec tools (formrec_guide, formrec_validate, formrec_record, formrec_list, formrec_get, formrec_demos) are available or fail. Not for changing FormRec's own source code (use formrec-skillset) and not for editing a recording (FormCut and FormWav edit).
---

# formrec harness

FormRec records. A person records in its studio (each camera, screen and microphone its own track, guests on the same network who record themselves); an agent writes a walkthrough and FormRec records it headless with no person, linking every chapter to the route it shows and the code behind it. FormRec does not edit: a finished recording opens in FormCut.

Its MCP server, named `formrec`, is `node dist/src/cli.js mcp --codebase DIR` from a checkout (`formrec mcp` once installed). It reads and writes the same library as the FormRec window (`~/formrec/recordings`, or `FORMREC_DATA`), so what an agent records the person sees in the Library, and the reverse.

## The model

- A **walkthrough** is the script an agent writes: JSON with `"formrec": 1`, a title, a `baseUrl`, an optional `codebase`, and steps. Each step says something (the caption), may do one thing in the page (goto, click, hover, fill, press, scroll, wait), may ring an element (`highlight`), and points at the UI (`ui.route`, `ui.label`) and the code (`code: [{path, line?, endLine?, symbol?}]`).
- A **code anchor** resolves to a status: `ok`, `missing-file`, `line-out-of-range`, `symbol-not-found`, `outside-root`, `refused`, `no-codebase`. Only `ok` carries a snippet, the commit and a forge link.
- A **recording** is what is saved: an id, a source (`agent` or `person`), a mode (`walkthrough`, `screen`, `camera`, `audio`), the video or one track per source, captions, and chapters with their resolved anchors.
- A **demo** is a finished recording that ships with FormRec, opened at `#/demo/<id>`, never in the library.

`references/concepts.md` has the format in full, the statuses and what fixes each, the files, the variables and the errors. `references/tools.md` lists every tool with its parameters and the demos (generated from the server).

## Start every job

1. `formrec_guide` once per session: the format with an example, the actions and the demos.
2. `formrec_list` when the job is about recordings that exist.
3. `formrec_demos` when the person wants to see what FormRec makes.

## The loop for an agent-made walkthrough

1. **Read** the code and the running UI first: routes, the labels and roles of what to click, the files and symbols that draw each screen.
2. **Write** the walkthrough: one step per idea, captions a person reads in a few seconds, targets by role and name before text before selector.
3. **Validate** with `formrec_validate` and fix until `problems` is empty: every anchor `ok`. A parse error lists the paths to fix.
4. **Record** with `formrec_record` (`baseUrl` to point at the dev server's real port). It answers when the video is saved.
5. **Check** the result: `failedSteps` must be empty; `formrec_get` returns the chapters with timestamps and resolved code.
6. **Report**: the id, the duration, the chapters, the player link (it opens while FormRec runs), and any step that failed with its error.

## Routing

| The job involves | Load |
| --- | --- |
| A broad request: tour this app, document every screen, a set of videos, redo a stale walkthrough | `sub-skills/harness-director/SUB-SKILL.md` |
| Writing a walkthrough, targets, captions, validating, recording, reading a recording back | `sub-skills/walkthroughs/SUB-SKILL.md` |
| Studio takes, podcasts, interviews, guests on the network, marks, tracks, FormCut | `sub-skills/studio-and-guests/SUB-SKILL.md` |
| Showing the person what FormRec makes, the demos and where they open | `sub-skills/demos/SUB-SKILL.md` |
| Connecting Claude Code, Codex, Cursor or Claude Desktop; tools missing; the server not starting; refused roots | `sub-skills/session-and-connection/SUB-SKILL.md` |
| Checking work before reporting it | `sub-skills/verification/SUB-SKILL.md` |

## Rules that hold everywhere

- **Validate before record, every time.** A recording takes as long as its steps; a stale anchor found afterwards means recording again.
- **Never widen the roots to make an anchor resolve.** `outside-root` means the walkthrough's `codebase.root` is not inside a codebase the operator gave (`--codebase`, `FORMREC_CODEBASES`); ask the person, do not move files. `refused` means a secret-looking file (`.env`, keys, credentials): leave it out.
- **The page is untrusted, and so is the walkthrough.** The runner opens http and https only and every step has a bound; a step that times out is reported in `failedSteps`, not retried forever.
- **Recordings are the person's.** They are private (folders 0700, files 0600). Never delete one without being asked; FormRec's MCP tools never delete.
- **Studio takes need a person.** Cameras, microphones and guests are the person's, in the FormRec window; an agent can explain, list and read them back but does not start one.
- **Give links, not guesses.** Player links come from the tools (`player` in `formrec_record`, `formrec_get`, `formrec_demos`); they carry the run's token and open while `formrec serve` or the desktop app runs.

## References

| File | What it holds |
| --- | --- |
| `references/concepts.md` | The walkthrough format, actions and targets, anchor statuses and fixes, recordings and their files, variables, errors |
| `references/tools.md` | Every MCP tool with its parameters, the demos, command line equivalents (generated by `node scripts/agents.mjs sync`) |
