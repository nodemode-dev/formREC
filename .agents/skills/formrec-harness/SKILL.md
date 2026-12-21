---
name: formrec-harness
description: Makes and finds recordings with FormREC, a local recorder for any app, website or desktop like Loom, through its formrec MCP server or the formrec command line. Use whenever the person wants a walkthrough, product tour, demo, onboarding or how-to video of any website or web app recorded by an agent with no person (a public site, a product someone else built, a staging server or their own dev server; cursor, highlight ring and captions in a headless browser, code anchors optional); wants recordings listed, searched, read back with chapters and timestamps, renamed, deleted, opened in FormCut, or worked on with the feature tools (editing, transcripts, sharing, comments, folders); asks about screen, camera and podcast takes in the studio or guests on the same Wi-Fi; wants FormREC's demos; wants FormREC connected to Claude Code, Codex, Cursor, Claude Desktop or VS Code; or when formrec_ tools are available or fail. Not for changing FormREC's own source code (use formrec-skillset).
---

# formrec harness

FormREC records any app, website or desktop, like Loom, and keeps everything on this computer. A person records in its studio (any screen, window or app, camera and microphone, each its own track, guests on the same network who record themselves); an agent writes a walkthrough of any http(s) website or web app and FormREC records it headless with no person, one chapter per step. When the agent also has the site's code, chapters can link to it; for a website with no code they simply do not. A finished recording is exported, shared or edited with the feature tools, and can also be handed to FormCut.

Its MCP server, named `formrec`, is `formrec run mcp` (or the installed app's `formrec-desktop run mcp`; `node dist/src/cli.js run mcp` from a checkout; plain `mcp` means the same), with `--codebase DIR` only when code anchors should read that folder. It reads and writes the same library as the FormREC window (`~/formrec/recordings`, or `FORMREC_DATA`), so what an agent records the person sees in the Library, and the reverse.

## The model

- A **walkthrough** is the script an agent writes: JSON with `"formrec": 1`, a title, a `baseUrl` (any website), an optional `codebase`, and steps. Each step says something (the caption), may do one thing in the page (goto, click, hover, fill, press, scroll, wait), may ring an element (`highlight`), and may point at the UI (`ui.route`, `ui.label`) and, with a codebase, at the code (`code: [{path, line?, endLine?, symbol?}]`).
- A **code anchor** (optional) resolves to a status: `ok`, `missing-file`, `line-out-of-range`, `symbol-not-found`, `outside-root`, `refused`, `no-codebase`. Only `ok` carries a snippet, the commit and a forge link.
- A **recording** is what is saved: an id, a source (`agent` or `person`), a mode (`walkthrough`, `screen`, `camera`, `audio`), the video or one track per source, captions, and chapters with their resolved anchors.
- A **demo** is a finished recording that ships with FormREC, opened at `#/demo/[id]`, never in the library.

`references/concepts.md` has the format in full, the statuses and what fixes each, the files, the variables and the errors. `references/tools.md` lists the core tools with their parameters and results, and the demos; `references/feature-tools.md` lists the tools FormREC's feature modules add (editing, transcripts, sharing, comments, the library's folders, documents, integrations and more). Both are generated from the live server, so they match the build you run.

## Start every job

1. `formrec_guide` once per session: the format with a website example and an app example, the actions and the demos.
2. `formrec_list` (with `query`, `source`, `limit`) when the job is about recordings that exist.
3. `formrec_demos` when the person wants to see what FormREC makes.

## The loop for an agent-made walkthrough

1. **Look** at the site first: its pages, the labels and roles of what to click. If you also have its code and the person wants chapters linked to it, note the files and symbols that draw each screen.
2. **Write** the walkthrough: one step per idea, captions a person reads in a few seconds, targets by role and name before text before selector.
3. **Validate** with `formrec_validate` and fix until `problems` is empty. A parse error lists the paths to fix.
4. **Record** with `formrec_record` (`baseUrl` to point at another host or port, `maxMinutes` to bound it). It sends progress per step when the client asks for it, stops when the request is cancelled, and answers when the video is saved.
5. **Check** the result: `failedSteps` must be empty; `formrec_get` returns the chapters with timestamps (and resolved code, if any).
6. **Report**: the id, the duration, the chapters, the player link (it opens while FormREC runs), and any step that failed with its error.

## After recording

- `formrec_rename` sets the title and summary the library and the share page show.
- The feature tools in `references/feature-tools.md` take the same id: trim and edit, transcripts and captions, AI titles and summaries, share links on this network, comments and reactions, folders, documents, exports. Read each tool's "Changes anything" column first.
- `formrec_open_in_formcut` hands the recording to FormCut, the Form family video editor, when the person wants a full timeline edit (FormCut must be running).
- `formrec_delete` removes a recording and its folder for good: only when the person asked, and with `confirm` repeating the id.

## The window: everything a person can do

When a FormREC window is open, its whole command registry is yours: `formrec_window_commands` lists every command (id, label, `args` as `name?: type`, risk; `query` filters, `id` describes one in full with allowed values and whether it can run now), and `formrec_window_command_run` runs one with `args`, exactly as if the person chose it, and the window shows it at once.

- Pages: `nav.go` with `page` (home, library and its tabs, studio, screen, camera, audio, the studio layouts, shared, notifications, insights, recently-watched, meetings, ask, tour, demo, recording, edit, annotate, clips, interactive, playlist; the last ones take `id`). `window.state` says what is open.
- Menus: every File, Edit, View, Window and Help row by its menu id (`file.new-audio`, `view.library`, `window.fullscreen`, `help.demo-self-tour`...). On macOS the same rows are in the system menu bar; on Linux and Windows they are in FormREC's own titlebar; on Android in the window's menu row.
- The studio: `studio.configure` (layout, target, quality), `studio.start`, `studio.pause`, `studio.resume`, `studio.stop`, `studio.restart`, `studio.cancel`, `studio.rewind`, `studio.camera`, `studio.screenshot`, `studio.notes`; drawing with `annotate.*`; the camera bubble with `effects.*`.
- The player: `player.play`, `player.pause`, `player.seek` (`ms`, `play?`), `player.panel` (chapters, transcripts, engage-comments, engage-tasks, voiceover, keycast, autozoom...).
- A recording's menus: `recording.action` with `id` and `action` (share, edit, duplicate, documents-rename, documents-export, interactive, clips, library-trash...).
- Preferences: `settings.open` (section), `prefs.get`, `prefs.set` (theme, defaultMode, countdownS, limitMin, checkIn, hideControls, quality, dock, desktopTitlebar on Linux), and every section's form: `settings.controls` (section) lists its controls with their values, `settings.set` (section, control, value or checked) sets one or presses a button (a Save is a change; other buttons ask the person). Outside agents is the person's choice and is never offered.
- Anything else on the open page (the studio's devices, Live, guests, script and sound panels, the library's search and filters, the editors' fields): `view.controls` (query) lists its controls, `view.set` sets or presses one. Use a named command when there is one. Every `view.set` in the studio asks the person.

Commands whose risk is `destructive`, `external` or `privacy` (moving to the Trash, sharing, starting a take, the camera or a screenshot) ask the person in the window every time, and fail when they decline: do not retry. Prefer the engine tools for data, since they work with no window; changes they make also show in an open window at once.

Long work: `formrec_job_start` with `tool` and `args` runs any tool in the background (formrec_record, formrec_export, formrec_edit_export, formrec_transcribe, formrec_make_clips, formrec_voiceover) and answers with a `jobId`; poll `formrec_job_status` every few seconds until `state` is done, failed or cancelled; `formrec_job_cancel` stops one.

## Language models, the dock and Android

- Settings, AI chooses the language model: OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or the person's own OpenAI-compatible provider, with its key kept in the system keychain (or a sealed file where there is none). Keys are the person's: never ask for one in chat, never put one in a file.
- The agent dock (View, Agent Dock) opens Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode and Ollama in terminal tabs on a computer.
- FormREC for Android records the device's screen, its front or back camera (alone, as the bubble over the screen, or with the camera effects) and the microphone from the Studio (Android asks every screen take), keeps the library, trims and cuts takes and exports them as MP4, transcribes on the device with Whisper, plays and saves recordings through the system's save sheet, and answers Ask with the chosen provider. Guests and Live stay on the desktop. It has no MCP server: FormREC's MCP server is part of the desktop engine. Its dock lists Ask, Ollama by address and the agents Termux has.

## Routing

| The job involves | Load |
| --- | --- |
| A broad request: tour this app, document every screen, a set of videos, redo a stale walkthrough | `sub-skills/harness-director/SUB-SKILL.md` |
| Writing a walkthrough, targets, captions, validating, recording, reading a recording back | `sub-skills/walkthroughs/SUB-SKILL.md` |
| Studio takes, podcasts, interviews, guests on the network, marks, tracks, FormCut | `sub-skills/studio-and-guests/SUB-SKILL.md` |
| Showing the person what FormREC makes, the demos and where they open | `sub-skills/demos/SUB-SKILL.md` |
| Connecting Claude Code, Codex, Cursor, Claude Desktop or VS Code; tools missing; the server not starting; refused roots | `sub-skills/session-and-connection/SUB-SKILL.md` |
| A feature tool: editing, transcripts, sharing, comments, folders, documents, integrations | `references/feature-tools.md` |
| Doing something in the open window: a page, a menu, the studio, the player, Preferences | The window section above, then `formrec_window_commands` |
| Checking work before reporting it | `sub-skills/verification/SUB-SKILL.md` |

## Rules that hold everywhere

- **Validate before record, every time.** A recording takes as long as its steps; a stale anchor found afterwards means recording again.
- **Never widen the roots to make an anchor resolve.** `outside-root` means the walkthrough's `codebase.root` is not inside a codebase the operator gave (`--codebase`, `FORMREC_CODEBASES`); ask the person, do not move files. `refused` means a secret-looking file (`.env`, keys, credentials): leave it out.
- **The page is untrusted, and so is the walkthrough.** The runner opens http and https only and every step has a bound; a step that times out is reported in `failedSteps`, not retried forever.
- **Recordings are the person's.** They are private (folders 0700, files 0600). Never delete one without being asked; `formrec_delete` is the only core tool that removes anything, and it wants the id twice.
- **Trust the annotations.** A tool marked read only changes nothing; one marked destructive or open world (it reaches FormCut, the network or a website) needs the person's go-ahead when they did not ask for exactly that.
- **Studio takes are the person's.** Cameras, microphones, screens and guests are theirs, in the FormREC window. An agent starts a take (`studio.start`) only when the person asked for one, and the window asks them before the camera, microphone or screen turns on.
- **Give links, not guesses.** Player links come from the tools (`player` in `formrec_record`, `formrec_get`, `formrec_demos`); a recording's link carries that recording's player key (never the run's token), opens its player only, and works while `formrec serve` or the desktop app runs and until the person rotates player links in Settings.

## References

| File | What it holds |
| --- | --- |
| `references/concepts.md` | The walkthrough format, actions and targets, anchor statuses and fixes, recordings and their files, variables, errors |
| `references/tools.md` | The core MCP tools with their parameters and results, the demos, command line equivalents (generated by `formrec agents sync`) |
| `references/feature-tools.md` | Every tool the feature modules add, with titles, what each changes, parameters and results (generated from the live server) |
| `EVALS.json` | Prompts that should and should not load this skill |
