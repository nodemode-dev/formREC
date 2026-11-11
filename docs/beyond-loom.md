# Beyond Loom

What FormRec does that Loom's own pages do not describe. Each section says what it does for a person, how to use it (the place in the app, the route, the MCP tool), what it needs, what was not verified, and what Loom offers.

How the Loom lines are worded. "Loom does not" appears only where a Loom page says so and the page is named. Where nothing was found, the line says "not found in Loom's documentation": that is a statement about what was read on 10 November 2026, not about the product. The pages were read by the 0.8.0 research pass; the three that carry a "does not" or "coming soon" claim (the live screen recorder page, the blur page and the editing page) were opened again while writing this file. The other URLs below are built from the research notes and were not opened again. Loom changes; check before quoting.

Loom sources: support.atlassian.com/loom/docs/ (called SA here), atlassian.com/blog/loom/ (AB), atlassian.com/software/loom (AS), loom.com, developer.atlassian.com.

System tools FormRec calls and never ships: FFmpeg (needed by most of what follows), Tesseract (only for reading text in pictures, optional), an X11 session (only for the native display feed, see `docs/parity/desktop.md`). Each is found at run time and the feature says what is missing.

## New in 0.8.0

### Interactive click-through demos

For a person: a recording with steps (a walkthrough, or any recording with chapters) becomes a demo a viewer walks through at their own pace. One picture per step, a box over the element the step used, the step's words as a callout, Back and Next, keys, a progress line and an end card with the recording's call to action. A hidden step's words and picture never leave the computer.

How: in the app, the Interactive demo action on a library card or the player's More menu opens `#/interactive/<id>`, where Build makes the pictures and the editor changes a step's words, hides a step or drags its box; edits survive a rebuild. Viewers get `/i/<shareId>` on the share listener, the tunnel and the relay, behind the same gates as `/v/<shareId>`; `?embed=1` is the embeddable page. The zip from Export opens offline (`demo.html` plus `img/`). Routes: `GET` and `PUT /api/interactive/:id`, `POST /api/interactive/:id/build`, `POST /api/interactive/:id/export`, `GET /api/interactive/:id/export.zip`. MCP: `formrec_interactive_demo` (read or build, with the links) and `formrec_interactive_export`. Keys in the player: Right, Space and Enter forward, Left and Backspace back, Home and End.

Needs: FFmpeg, to take the pictures (WebP, or PNG when this FFmpeg has no WebP encoder). The target box exists only for steps a walkthrough recorded with a box; a person's recording has chapters but no boxes, so its steps get pictures without a box over them.

Not verified: Firefox, the tunnel run separately from the LAN listener, sign-in on `/i/`, the PNG fallback, `anon_email` on `/i/`.

Loom: video with call-to-action buttons, questions, reactions and comments; no viewer-clicks-through-captured-screens demo found in Loom's documentation. Pages read: https://www.atlassian.com/blog/loom/interactive-product-demo, https://support.atlassian.com/loom/docs/loom-ai-features/, https://www.atlassian.com/software/loom/editing, https://www.loom.com/ai.

### Automatic zoom to the action

For a person: the picture zooms to where the click or the typing happens, eases in before it, holds, and eases out, in the player and in every export. Nearby moments merge into one zoom; the scale is the one that makes the target fill about half the frame, never above 2.5x, and the view never leaves the picture. Zooms the person made are never overlapped, and the recorded files are not changed.

How: the player's Zoom panel lists the places with Preview and Apply, and Apply all. Routes: `GET /api/autozoom/:id` (suggestions, options `fill`, `minScale`, `maxScale`, `easeMs`, `minHoldMs`, `mergeGapMs`, `pointScale`), `POST /api/autozoom/:id` (apply some or all), `DELETE /api/autozoom/:id` (take the automatic zooms off, the person's own stay), `GET` and `PUT /api/autozoom/:id/clicks`. MCP: `formrec_auto_zoom` (with `dryRun`). Where the places come from: a walkthrough's clicks and typing with each step's target box; for a person's recording the take's `clicks.jsonl` (the studio logs clicks made in its own tab; the browser extension logs clicks in a recorded tab), else the desktop app's click log, else the click ripples on the annotate track.

Needs: FFmpeg for exports. Applied zooms are zoom items on the annotate track (the `annotate` feature), which the player and edit's one exporter draw; edit has no separate zoom operation.

Not verified: the extension's service worker sending clicks in a real browser, the studio uploading clicks in a real take, Firefox. A screen or window recording made outside the studio tab and the extension has no clicks unless the desktop app logged them.

Loom: auto-zoom is listed under "New features coming soon" on the editing page ("Automatically highlights key moments with smart, dynamic zooms"), https://www.atlassian.com/software/loom/editing, also in https://www.atlassian.com/blog/loom/scaling-knowledge-with-loom (2025-06-18). It is not on the 2026 Mac pages read (https://www.atlassian.com/blog/loom/all-new-loom-for-mac). Loom's click highlight is a marker without zoom (https://support.atlassian.com/loom/docs/highlight-your-mouse-clicks/).

### Automatic redaction

For a person, three layers. (1) A walkthrough: before a frame is captured, the runner covers password fields, payment and one-time-code autofill fields, fields marked `data-formrec-redact`, text and values that look like keys, tokens, card numbers or emails, and anything the walkthrough's `redact` list names, so the recording never holds it. On by default. (2) Words: spoken or written emails, card numbers (Luhn checked), phone numbers, keys and tokens in the transcript, captions and AI outputs are replaced with a fixed word such as "[redacted card]". (3) Pictures: frames are sampled and read, and each find becomes a suggested blur with a time span and a box.

How: the player's Privacy panel lists findings by kind and time (never the value) with Apply. Routes: `GET /api/redact/:id`, `POST /api/redact/:id` (`ids`, `what`: all, transcript or frames), `POST /api/redact/:id/scan` (202). MCP: `formrec_redact_scan`, `formrec_redact_apply`. Applied picture blurs are blur items on the annotate track; the source video is never changed. Replies hold kinds, places, times and boxes only.

Needs: FFmpeg and Tesseract for layer 3 (Tesseract is optional; without it the scan says so and layers 1 and 2 still work). Layer 1 needs nothing beyond the runner. Layer 1 is a runner option (`autoRedact`, default on) with no switch in the CLI or the MCP tools.

Not verified: non-English OCR, spoken digits ("four one one one"), frames sampled closer than one second, a composed studio layout. What the page script cannot cover: text drawn in a canvas or an image (the frame scan is the layer for those), a key split over several text nodes, the first characters of a key typed into a field before it looks like one (an unprefixed random key), and one frame when an insertion takes longer than 80 ms to scan. Keys and card numbers in a step's words, title, the summary, the goal and a goto address are masked; an email in a step's words is left, since it is often meant to be read. Baselines recorded before 0.8.0 still hold the page text until re-recorded.

Loom: the person picks page elements to blur in the Chrome extension, DOM-based sites only, on Business, Business + AI and Enterprise plans; Google Docs, Notion and Figma are not supported (https://support.atlassian.com/loom/docs/blur-sensitive-information/, opened again for this file). Automatic detection and transcript redaction were not found in Loom's documentation (also https://support.atlassian.com/loom/docs/choose-your-recording-mode/, https://support.atlassian.com/loom/docs/loom-ai-features/). FormRec's manual blur (annotate, R1-49) is the counterpart of Loom's; layers 1 to 3 are the additions.

### Live streaming while recording

For a person: a studio take goes live to RTMP or RTMPS destinations (YouTube, Twitch, LinkedIn, Facebook or a custom server) while it records. What is sent is what the player would show: the screen with the camera bubble placed by the effects layout, or the camera alone, H.264 and AAC, 360 to 1080 high. The recording never depends on the stream: a destination that refuses or drops is retried with a growing wait and the take goes on and saves whole.

How: the studio's side column has a Live panel to add destinations (name, ingest address, stream key); a key is typed once and never shown again. The record bar shows live, reconnecting or failed with the reason, and seconds sent, in space reserved from the first frame. A take streams to every enabled destination when it starts, or start and stop one with the routes. Routes: `GET`, `PUT` and `DELETE /api/live/destinations`, `POST`, `DELETE` and `GET /api/live/:sessionId`. MCP: `formrec_live_destinations`, `formrec_live_status`.

Needs: FFmpeg. Keys are write-only: a 0600 file in a 0700 folder, masked on every read, removed from error text.

Not verified: any vendor's real ingest (YouTube, Twitch, LinkedIn, Facebook), RTMPS (only RTMP to a local FFmpeg server was run), macOS and Windows (the feed uses extra pipes that were run on Linux). Known limits: the stream key is in the destination FFmpeg's command line, so another local user can see it with `ps`; guests' tracks are not in the feed; latency is about 4 to 6 seconds; the stream stalls while the take is paused.

Loom: Loom's live screen recorder page says "While Loom does not offer live streaming, you can record your screen in real-time and share it instantly" (https://www.loom.com/products/live-screen-recorder, opened again for this file; also https://www.loom.com/products/youtube-screen-recorder).

### Short clips

For a person: the best 15 to 60 second highlights of a recording, each cut at sentence ends and made as a 9:16, 1:1 or 16:9 video with burnt-in captions. 9:16 stacks the screen above the camera when the take has both, else a centred crop of the screen. Each clip is a recording of its own in the library (open it, share it, edit it) that records which recording and span it came from; the source is never changed.

How: the Short clips action (library card menu, the player's More menu) opens `#/clips/<id>`: pick shapes, how many, captions, Make clips. Routes: `GET /api/clips/:id`, `GET /api/clips/:id/highlights` (the picks without making anything), `POST /api/clips/:id`, `DELETE /api/clips/:id/:clipId`. MCP: `formrec_make_clips` (your own spans through `picks`, moved to sentence ends), `formrec_list_clips`. Picking: the AI provider of Settings, AI when one is set up, else a stated heuristic (sentence ends, viewers' heatmap, chapter starts, speech density, closeness to 30 seconds, ending punctuation); the rule is returned with the picks.

Needs: FFmpeg, and a transcript or chapters to cut at. Quality `sd` is 720 on the short side, `hd` is 1080. Clips of the cover kind skip the annotate track. Burnt captions can double with the player's captions when CC is on.

Not verified: a real AI provider's picks (the provider is a fake that checks the documented request shape), clips from very long recordings, playback of 9:16 clips in third-party apps.

Loom: trim, stitch and insert-section editing; AI Overlays (early access, October 2026) add titles and key-point highlights, not reels; highlight reels and vertical clips were not found in Loom's documentation (https://www.atlassian.com/software/loom/editing, https://support.atlassian.com/loom/docs/loom-ai-features/).

### Keystrokes on screen

For a person: shortcuts and named keys (Ctrl+K, Enter, Tab x3) shown as a keycap over the picture, in the player, optionally on the share page, and drawn into exports. Typed text is never kept: typing in a walkthrough is a count ("typed 12 characters"), plain characters are dropped, and a secret fill leaves nothing.

How: the player's Keys panel sets on or off, the place (six), the size (1 to 5), how long each shows (400 to 6000 ms) and whether share pages show it (a per-video workspace setting, off until the owner turns it on). Sources: a walkthrough's own presses; a tab recorded with the browser extension with "Keystrokes (shortcuts and named keys)" ticked in its popup. Routes: `GET` and `PUT /api/keycast/:id`; the extension posts to its scoped `POST /api/extension/x/recordings/:id/keys`. MCP: `formrec_keycast` (counts and choices, never the labels).

Needs: FFmpeg for the drawn keycaps in exports. Exports draw at most 240 keycaps.

Not verified: a real Chrome extension in a real tab, keys through the relay, a re-recorded walkthrough's keys, Firefox. Not built: the plan named an opt-in shortcut log in the desktop app while recording; the code has the walkthrough and the extension as the only sources.

Loom: a click highlight only, in the desktop app on paid plans; keystroke display was not found in Loom's documentation (https://support.atlassian.com/loom/docs/highlight-your-mouse-clicks/, https://support.atlassian.com/loom/docs/use-looms-keyboard-shortcuts/).

### Scene chapters

For a person: chapters for recordings with little or no speech, from what changes on screen. A page change makes a chapter; a cursor move or typing does not. The cuts merge with the chapters the recording already has: a cut near a chapter's start moves it to the cut, and a cut in a long silent stretch becomes a chapter of its own. Names come from the walkthrough step, else the largest text at the top of the frame, else "Scene N"; text that looks like a secret is never used.

How: in the AI panel's chapters editor, the "Suggest chapters from screen changes" button fills the suggestions, which the person accepts like any edit. Route: `GET /api/ai/:id/scenes` (saves nothing). MCP: `formrec_scene_chapters`.

Needs: FFmpeg; Tesseract is optional, for titles. Threshold 0.02 on 5 frames per second at 320 pixels, at least 4 seconds between cuts; measured: cursor and typing at most 0.012, page changes at least 0.027.

Not verified: pauses in a studio take are ignored; the older heuristic chapter split in `heuristic.ts` still uses a 0.35 threshold and is not this feature. Under heavy load a page can take seconds to load after a step's goto begins, so a scene cut can come up to the feature's 4 second action window after the step's action time; the test checks that window and that the video's length matches the run's clock.

Loom: auto chapters are based on the transcript, need one, and are skipped for recordings under 60 seconds and for mobile recordings (https://support.atlassian.com/loom/docs/how-auto-titles-summaries-and-chapters-work/, https://support.atlassian.com/loom/docs/loom-ai-features/). Chapters from screen changes were not found in Loom's documentation.

### Jira work items and Loom MCP V2 objects

Added in 0.8.0 to match Loom's October 2026 changes, not beyond them. `formrec_agent_prompt_to_jira` (route `POST /api/integrations/agent-work-item/:recording`, a row in the player's Prompt for agent dialog) sends a recording's agent prompt to Jira as a work item, assigned to an agent account or a person found with Jira's Find users. The `objects` tools (`formrec_objects_list`, `formrec_objects_content` up to 20 per call, `formrec_object_share`, `formrec_object_interact`, `formrec_folder_create`, `formrec_folder_update`, `formrec_folder_delete`) follow the shape of Loom MCP V2. Not verified against a real Jira; the batch limit of 20 is FormRec's. Loom: https://developer.atlassian.com/cloud/rovo-mcp/changelog/ (2026-10-16 and 2026-10-23), https://www.atlassian.com/blog/loom/record-for-agents (2026-10-22).

## Beyond Loom since earlier releases

Each of these has its own parity page with the code and the tests.

### Agent walkthroughs with staleness checks

An agent writes a JSON list of steps and a headless browser records it with no person; each step keeps a fingerprint of its element and its picture. `formrec check` replays it and reports each step same, changed or broken; `formrec rerecord` re-records only the steps that changed. Tools: `formrec_record`, `formrec_walkthrough_check`, `formrec_walkthrough_rerecord`, `formrec_walkthrough_schedule`, `formrec_walkthrough_freshness`. Needs Playwright's Chromium and FFmpeg. See `docs/parity/wtdiff.md` and `docs/parity/runner.md`. Loom: not found in Loom's documentation; Record for agent has a person narrate and turns it into an agent prompt (https://www.atlassian.com/blog/loom/record-for-agents, https://www.atlassian.com/blog/loom/introducing-loom-video-prompts).

### Code-aware bug reports

A tab recorded with the extension's Bug report toggle keeps console lines, failed requests and device details; stack frames are mapped to the source files and lines of the walkthrough's `codebase`, and the issue drafts carry them. See `docs/parity/ai.md` (R2-37), `docs/parity/extension.md` and `docs/parity/wtdiff.md`. Loom: Bug Reports mode captures device information, console and network logs and can go to Jira; a link to source code was not found (https://support.atlassian.com/loom/docs/loom-ai-features/).

### A track per source, guests at full quality

Screen, camera and each microphone are separate tracks written as they arrive, one writer per track. A guest on the local network records their own tracks in the host's take at the guest device's full quality instead of through a video call. Needs the guest listener turned on (HTTPS, paired by a one-time code). See `docs/parity/studio.md` and `docs/parity/phone.md`; tests `tests/sessions.test.ts` and `tests/guests.test.ts`. Loom: not found in the pages read.

### A relay you own, everything sealed

A small server on the person's own domain serves share pages when the computer is off; the computer stays the source of truth and pushes only allowlisted files. With `FORMREC_RELAY_SEAL_KEY` every file the relay writes is AES-256-GCM sealed at rest (the relay still sees plain bytes while serving). See `docs/relay.md` and `docs/parity/relay.md`. Not deployed to a real Cloud Run, VPS or Caddy here. Loom: not applicable to a cloud product, not checked.

### Team spaces through a synced folder

No two computers write the same file: each keeps its own state file under `.formrec-sync/` in a folder Dropbox, iCloud Drive, OneDrive or Syncthing already syncs; concurrent edits arrive as a conflicted copy to pick from. See `docs/parity/teamsync.md`. Not run with a real sync client. Loom: Spaces with folders exist (https://support.atlassian.com/loom/docs/use-spaces/); no folder sync found.

### Analytics into PostgreSQL, BigQuery and Snowflake

One versioned schema leaves the computer to a folder (CSV or NDJSON), PostgreSQL, BigQuery, Snowflake or signed webhooks, on demand or on a schedule; tool `formrec_analytics_export`. See `docs/analytics.md` and `docs/parity/analytics.md`; the warehouses are local fakes that check the documented request shapes, none was reached. Loom: an admin CSV export (https://support.atlassian.com/loom/docs/engagement-insights-data-exports/); the warehouses were not found.

### Slides whose changes become chapters

In the studio's Slides layout, each slide change while recording adds a mark titled by the image's file name (else "Slide N"), so the chapters follow the slides. See `docs/parity/studio.md` (R1-57). Loom: chapters are transcript based; this was not found in Loom's documentation.

### Pages in form.md

Publish to form.md writes a page with the share link, summary, chapters, tasks and optionally the transcript; with "Video in the page" the page carries a copy of the share's MP4 that plays in form.md and its published sites. See `docs/integrations.md` and `docs/parity/integrations.md` (R4-76). Not applicable to Loom (form.md is the Form family's own workspace).

### The MCP tool set

119 tools in the generated references: 9 core (`.claude/skills/formrec-harness/references/tools.md`) and 110 from features (`feature-tools.md`), over stdio, HTTP and the relay, each with a title and honest hints. See `docs/parity/agents.md`. Loom: its tools live in the Atlassian Rovo MCP server, now a V2 object-based set (https://developer.atlassian.com/cloud/rovo-mcp/changelog/).
