# froom design

## What it is

A walkthrough is a sequence of steps through a UI. froom records one as a video and keeps the structure: each chapter has a time range, what was said, the UI it shows (route, selector, page URL) and the code it is about, resolved at a commit. The structure is what makes a froom more than a screen recording: it can be searched, checked for staleness when the code moves, regenerated, and read by an agent.

## Two ways in

1. **A person records.** The browser records the screen and microphone; the person drops marks. Marks become chapters; typed anchors are resolved on save against the codebase `froom serve --codebase` was given.
2. **An agent makes it.** The agent writes a walkthrough script (`froom_guide` explains the format), checks it with `froom_validate` until every anchor is `ok`, and calls `froom_record`. froom plays the script in headless Chromium with an injected cursor, ring and caption bar and records the page. No person, no screen permission.

Both write the same `froom.json`.

## Headless versus a real screen

The agent path records the page only, not the desktop: it is reproducible, needs no permission and runs on a server. Desktop apps in the family are web views, so their UI can be toured the same way through their dev server. A native-window path (Tauri shell capturing a window) is a later option.

## Next

1. **Voice.** Narrate `say` with a voice from formwav, time each step to its audio instead of reading time, and mux the narration. The step timing hook is `readingMs`.
2. **Edit in formcut.** Export a formcut project (video, chapters as markers, captions) through formcut's MCP, so a froom can be trimmed, zoomed on the ring and rendered as MP4.
3. **Staleness.** `froom check <id>` re-resolves a froom's anchors at the current commit and reports chapters whose code moved or vanished; re-record the agent-made ones from their `walkthrough.json`.
4. **Code-first walkthroughs.** An agent tool that proposes a walkthrough from a codebase: routes from the router, components per route, handlers per control, so the anchors come from the code rather than being typed.
5. **Desktop app.** The family shell (formvis v1.96.4: splash, title bar, menus, status bar, Preferences, tokens) and a Tauri window around `froom serve`, registered with formcompiler and listed on formai.studio.
6. **Camera bubble and trimming** in the person recorder; seekable WebM (MediaRecorder output has no duration index).
7. **Sharing.** Frooms are local files today. Publishing one (a link others can open) is an owner decision: where it is hosted and who can see it.

## Known limits

- The headless runner opens any http(s) address the walkthrough names, including loopback and private ones: touring a local dev server is the point. Run froom where the agent driving it is trusted to browse.
- Code anchors are resolved at the commit checked out when recording; an uncommitted change shows in the snippet but not in the commit.

## Owner decisions

- Licence (Apache-2.0 assumed, like most of the family).
- The name: the repo is `froom`; the family's display rule would make it FormRoom or Froom.
- Whether froom joins formcompiler releases and the formai.studio catalogue, and when.
