# src HASHOUT log

The server's decisions and why, newest last. Read before changing `src/`.

Current build version: v0.2.0
Last updated: 2026-11-10 · v0.2.0 demo files and /api/info (#demo-files)

## v0.2.0 · demo files and /api/info {#demo-files}

- refers-to: server/http.ts `serveClient`, `serveDemo`, `DEMO_IDS`, `DEMO_FILE`, the `info` route; scripts/make-demos.mjs
- logged: v0.2.0 · 2026-11-10

The client's demos are served at `/demos/:demo/:file` without the token: they are part of the client, like `app.js`, and hold no one's data. The rule that a request never names the file it gets still holds: the demo must be in `DEMO_IDS` and the file must match `DEMO_FILE` (recording.json, poster.png, the media names the library allows), the path has exactly three parts, and only GET is answered. Media go through `sendFile`, so the player can seek with Range.

`scripts/make-demos.mjs` makes both demos with FormRec: FFmpeg draws the two cameras and flite speaks the two voices, a host and a guest record a real take in two Chromium browsers using those files as fake devices, and `formrec record` plays the self tour against the same server. The recorder runs as a child process: run in the server's own process with a blocking call it froze the server and every step timed out. The exported recordings drop this computer's codebase path, the commit and the forge links, because the demos are remade before a release and the commits are signed (new hashes) when they are sent.

`GET /api/info` returns `{ version }` behind the token, for the status bar.
