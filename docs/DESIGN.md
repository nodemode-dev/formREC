# FormREC design

## What it is

FormREC (formerly froom) records walkthroughs, podcasts, corporate messages and live feeds. The first slice, below, is walkthroughs.


A walkthrough is a sequence of steps through a UI. formrec records one as a video and keeps the structure: each chapter has a time range, what was said, the UI it shows (route, selector, page URL) and the code it is about, resolved at a commit. The structure is what makes a recording more than a screen recording: it can be searched, checked for staleness when the code moves, regenerated, and read by an agent.

## Two ways in

1. **A person records.** The browser records the screen and microphone; the person drops marks. Marks become chapters; typed anchors are resolved on save against the codebase `formrec serve --codebase` was given.
2. **An agent makes it.** The agent writes a walkthrough script (`formrec_guide` explains the format), checks it with `formrec_validate` until every anchor is `ok`, and calls `formrec_record`. formrec plays the script in headless Chromium with an injected cursor, ring and caption bar and records the page. No person, no screen permission.

Both write the same `recording.json`.

## Headless versus a real screen

The agent path records a web page only, not the desktop: it is reproducible, needs no permission and runs on a server. It works on any http(s) site or web app, public or signed in, whoever built it; code anchors are an option for the ones whose code the agent has. Native apps and the whole desktop are recorded by a person through the studio's screen capture (any screen, window or app), like Loom. A native-window path for agents (the Tauri shell capturing a window) is a later option.

## Next

1. **Voice.** Narrate `say` with a voice from formwav, time each step to its audio instead of reading time, and mux the narration. The step timing hook is `readingMs`.
2. **Edit in formcut.** Export a formcut project (video, chapters as markers, captions) through formcut's MCP, so a recording can be trimmed, zoomed on the ring and rendered as MP4.
3. **Staleness.** `formrec check <id>` re-resolves a recording's anchors at the current commit and reports chapters whose code moved or vanished; re-record the agent-made ones from their `walkthrough.json`.
4. **Code-first walkthroughs.** An agent tool that proposes a walkthrough from a codebase: routes from the router, components per route, handlers per control, so the anchors come from the code rather than being typed.
5. **Desktop app.** The family shell (formvis v1.96.4: splash, title bar, menus, status bar, Preferences, tokens) and a Tauri window around `formrec serve`, registered with formcompiler and listed on formai.studio.
6. **Camera bubble and trimming** in the person recorder; seekable WebM (MediaRecorder output has no duration index).
7. **Sharing.** Recordings are local files today. Publishing one (a link others can open) is an owner decision: where it is hosted and who can see it.

## Wider scope: podcasts, corporate comms, feeds and lines

On 2026-11-09 the scope widened from UI walkthroughs to recording in general: corporate comms, podcasts, and simple live video and audio feeds and contributor lines. What the tools people already use do, and what FormREC takes from each:

| Tool | What it is known for | Take for FormREC |
|---|---|---|
| Riverside, Zencastr, SquadCast (now in Descript) | Remote podcast studio in the browser; each guest recorded locally at full quality and uploaded progressively; one track per person; transcripts; AI clips | Local-first double-ender recording, progressive upload, track per participant, clips |
| Descript | Edit audio and video by editing the transcript; filler-word removal; Studio Sound | Text-based editing and speech clean-up, through formcut and formwav |
| StreamYard, Restream, Ecamm, OBS | Live shows to several destinations; guests on air; lower thirds, logos, layouts | Live output (RTMP, SRT, WHIP) to several destinations; scenes and brand overlays |
| Cleanfeed, ipDTL, Source-Connect | Broadcast-grade remote contributor lines (the ISDN replacement): low latency, mix-minus, per-line recording | Contributor lines with mix-minus, talkback, a recording per line |
| Loom, Vidyard, Zoom Clips | Async video messages: instant share link, viewer analytics, timestamped comments, calls to action, AI summary | Share links, summaries and chapters (already have), comments, viewer counts |

What the family already has:
- formwav: remote recording over the local network with a track per guest (`backend/app/routers/room.py`, paired devices from `remote.py`), shared editing (`share.py`) and voices.
- formcut: transcription, speech checks, scene finding, cut-down plans and rendering over MCP.
- formencoder: encoding.
FormREC should orchestrate these, not rebuild them.

### Phases

Phases 1 and 2 were built on 2026-11-09 (local network only). The direction then was to leave editing, transcripts and clean-up to FormCut and FormWav. 0.4.0 changes that: FormREC is a general recorder for any app, website or desktop with every Loom feature built in as feature modules (`src/features/`), and FormCut and FormWav stay one hand-off away for a full edit.


1. **Studio: local tracks (built).** Record the screen, the camera and every microphone as separate tracks (not one mixed WebM), plus a camera bubble in the composed view. Pause and resume. Seekable output. Audio-only mode for podcasts.
2. **Remote guests (double-ender; built for the local network).** A guest opens a link; each side records itself locally at full quality and uploads in chunks while recording, so a dropped call loses nothing. Live conversation runs over WebRTC; the recordings never depend on it. Start on the local network with formwav's pairing and room model; going over the internet needs a relay (TURN) and a signalling service on GCP, which is an owner decision.
3. **Lines and feeds.** Contributor lines with mix-minus (each line hears everyone but itself) and talkback; a per-line level meter and a recording per line. Live output of the programme mix to RTMP, SRT or WHIP destinations, several at once.
4. **Post: transcripts and text editing.** Transcribe through formcut, edit by transcript, remove filler words and silences, clean up speech with formwav, cut clips for social, export audio (WAV, MP3) and an RSS-ready episode file.
5. **Corporate comms.** Brand kit (logo, colours, intro and outro, lower thirds), teleprompter, templates (all-hands, product update, onboarding), captions and translated captions, approval before sharing.
6. **Sharing and analytics.** A share link with views, watch-through and timestamped comments, and access by org (it fits the NodeMode org model). This needs hosting and sign-in, so it is an owner decision.

The walkthrough features stay: they become one recording type (walkthrough, podcast, meeting, message, live show) among several, and code anchors stay the thing no other tool has.

## Known limits

- Guests and the certificate: a guest accepts a certificate this computer made, so the browser's warning looks the same for an impostor on the same network. The host's studio shows the certificate fingerprint; a guest who wants to be sure compares it in the browser's certificate view. Pairing by QR code carrying the fingerprint would close this; not built.
- A guest follows the host by polling (every 500 ms). A pause and resume shorter than that, or one a throttled background tab misses, is recorded by the guest as sound. Every pause is kept in the recording (`pauses`) so an editor can cut the guest's tracks to match.
- Guests on the local network only. Guests from anywhere need a relay (TURN) and signalling on GCP: an owner decision.
- Clock alignment between host and guests comes from the round trip of each poll (good to tens of milliseconds on a local network). Fine alignment by audio is FormCut's or FormWav's job.

- The headless runner opens any http(s) address the walkthrough names, including loopback and private ones: touring a local dev server is the point. Run formrec where the agent driving it is trusted to browse.
- Code anchors are resolved at the commit checked out when recording; an uncommitted change shows in the snippet but not in the commit.

## Owner decisions

- Licence (Apache-2.0 assumed, like most of the family).
- Whether formrec joins formcompiler releases and the formai.studio catalogue, and when.
