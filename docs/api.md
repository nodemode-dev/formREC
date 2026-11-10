# FormRec local API

FormRec's API is the one its own client uses. It is generated from the route lists at the top of the route files
(`node dist/src/features/integrations/api-doc.js > docs/api.md` after `npm run build`); a test fails when this file
is out of date.

## The loopback server

It listens on 127.0.0.1 only and answers only loopback host names. The port is in `<data>/servers/` (see
`src/store/server-file.ts`) and in the link `formrec serve` prints. Every `/api` route needs the run's token:

    Authorization: Bearer <token>

or `?token=<token>` for media a `<video>` element fetches itself. The token is printed by `formrec serve` (it is
in the link it opens) and a new one is made each run. Bodies are JSON unless a row says otherwise; errors are
`{ "error": "..." }` with a 4xx or 5xx status.

    curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/api/recordings

From `src/server/http.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/` | the client |
| GET | `/demos/:demo/:file` | a demo shipped with the client (fixed ids and file names, no token) |
| GET | `/brand/:file` | the app mark and favicon (a fixed list of names, no token) |
| GET | `/api/info` | { version, dataDir, cli } (Settings shows the data folder and how to connect MCP) |
| GET | `/api/recordings` | list |
| GET | `/api/recordings/:id` | one recording |
| GET | `/api/recordings/:id/:file` | video.webm, captions.vtt, chapters.vtt |
| POST | `/api/uploads` | body = webm from the recorder; returns { id } |
| PUT | `/api/uploads/:id` | body = PersonRecording JSON; saves the recording |
| DELETE | `/api/recordings/:id` |  |

From `src/server/studio-routes.ts`:

| method | path | what it does |
|---|---|---|
| POST | `/api/sessions` | { title, mode } -> session (and the room follows it) |
| GET | `/api/sessions/:id` | { session, now, guests } |
| POST | `/api/sessions/:id/control` | { action: start \| pause \| resume \| stop } |
| POST | `/api/sessions/:id/tracks` | { kind, mime, startedAt } -> the host's track |
| POST | `/api/sessions/:id/tracks/:t/chunks` | ?seq=n, body = WebM bytes |
| POST | `/api/sessions/:id/tracks/:t/end` | { durationMs } |
| POST | `/api/sessions/:id/save` | PersonRecording JSON -> recording |
| GET | `/api/sessions?unsaved=1` | { takes }: takes that never became recordings (crash recovery) |
| POST | `/api/sessions/:id/recover` | { title?, summary? } -> recording (an unsaved take, closed at its last write) |
| DELETE | `/api/sessions/:id[?cancel=1]` | discard an unsaved take explicitly (cancel=1: the studio's own live take) |
| POST | `/api/sessions/:id/tracks?source=system` | the computer's sound as its own track (host-system) |
| GET | `/api/rtc?after=n` |  |
| POST | `/api/rtc` | the host's signalling |
| GET | `/api/guests` |  |
| PUT | `/api/guests` | the guest listener: state, { enabled } |
| POST | `/api/guests/code` | a one-time pairing code |
| DELETE | `/api/guests/devices/:id` | forget a paired device |
| POST | `/api/recordings/:id/formcut` | open the recording in FormCut |

From `src/features/agents/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/agents` | { server, clients: [{ id, name, config, found, state, snippet }], tools: [names] } |
| POST | `/api/agents/install` | { client } -> { said: [lines], clients }   writes that client's config, with a backup |

From `src/features/ai/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/ai/settings` | provider, model, auto outputs, hasKey (never the key) |
| PUT | `/api/ai/settings` | { provider?, model?, auto?, key?: string \| null } |
| GET | `/api/ai/recordings/:id` | ai.json (empty when nothing was made) |
| POST | `/api/ai/recordings/:id/generate` | { kinds, tone?, target?, provider? } |
| PUT | `/api/ai/recordings/:id/outputs/:kind` | { text, items? } an edit by the person |
| POST | `/api/ai/recordings/:id/tasks/:n` | { done } check a task off |
| POST | `/api/ai/recordings/:id/frames` | a frame at each step (ffmpeg) |
| POST | `/api/ai/recordings/:id/voice` | { script? } a synthesised voice-over (local TTS) |
| POST | `/api/ai/recordings/:id/translate` | { kind, to } |
| POST | `/api/ai/recordings/:id/apply` | { kind: title \| summary \| overlays \| jira-updates, which? } title or summary: use it as the recording's own; overlays: onto the annotate track; jira-updates: Jira work items (integrations) |
| GET | `/api/ai/recordings/:id/jira-updates` | { updates }: the suggested updates, as apply would create them |
| POST | `/api/ai/recordings/:id/avatar` | { on } the synthetic avatar that speaks the voice-over (avatar.ts) |
| GET | `/api/ai/recordings/:id/figma` | a zip: a PNG at each step and README.txt, for Figma (figma.ts) |
| GET | `/api/ai/material/:id?kind=` | the material and instruction (what the agent provider hands out) |
| GET | `/api/ai/search?q=&id=` | moments that match |
| POST | `/api/ai/ask` | { question, id? } an answer with citations |

From `src/features/annotate/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/annotate/:id` | the track ({ formrec: 1, kind: 'annotate', items: [] } when none) |
| PUT | `/api/annotate/:id` | replace the track (the editor's save, the studio's take) |
| POST | `/api/annotate/:id/items` | { items: [...] } add items (an existing id is replaced) |
| DELETE | `/api/annotate/:id/items/:itemId` | remove one item |
| POST | `/api/annotate/:id/clicks[?zoom=1]` | the desktop agent's click log (schema.ts ClickLogSchema) |
| POST | `/api/annotate/:id/auto-zoom` | { scale? } zoom keyframes on the click areas |
| GET | `/api/annotate/:id/filter?width&height[&fps]` | the FFmpeg filter graph an export would use (text) |

From `src/features/desktop/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/desktop/settings` | the desktop app's settings (defaults until saved) |
| PUT | `/api/desktop/settings` | save them (validated; the page then hands them to the shell) |
| PUT | `/api/desktop/recordings/:id/clicks` | the take's system-wide click log (desktop-clicks.json), then imported |
| GET | `/api/desktop/recordings/:id/clicks` | read it back |

From `src/features/documents/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/documents/info` | { ffmpeg, extension, mime, schemes } |
| GET | `/api/documents/package/:id` | the recording as a .frec download |
| POST | `/api/documents/import?name=<file>` | body = a .frec or a video (videos through the library importer) { recording, kind } |
| POST | `/api/documents/open` | { path } a .frec or video on this computer (File > Open, the file association) |
| GET | `/api/documents/recent` | the recent list, newest first |
| POST | `/api/documents/recent` | { id } mark a recording opened |
| DELETE | `/api/documents/recent[?id=]` | clear the list, or drop one |
| POST | `/api/documents/reveal/:id` | show the recording's folder in Finder, Explorer or Files (loopback peers only) |
| PATCH | `/api/documents/recordings/:id` | { title } rename through the one rename (src/mcp/tools.ts); the id stays |
| GET | `/api/documents/deeplink?url=` | a formrec:// link parsed (deeplink.ts) |
| POST | `/api/documents/export/:id` | { format, layout, captions } start an export job |
| GET | `/api/documents/jobs/:job` | the job: state, progress, file |
| GET | `/api/documents/exports/:id` | the exports a recording has |
| POST | `/api/documents/poster/:id` | the poster (edit-thumb.png), made by edit now when there is none |

From `src/features/effects/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/effects/:id` | { recordingId, stored, effects } (the defaults when nothing is stored) |
| PUT | `/api/effects/:id` | EffectsPatch JSON -> the stored effects (merged over what is there) |
| DELETE | `/api/effects/:id` | forget the layout (the player falls back to the default bubble) |
| PUT | `/api/effects/:id/avatar` | body = PNG, at most 512 KB -> saved as effects-avatar.png beside the recording |
| GET | `/api/effects/-/prefs` | { stored, prefs: { bubble, mirror } } the viewer's current bubble choices |
| PUT | `/api/effects/-/prefs` | { bubble?, mirror? } -> saved by the studio's effects panel; read by the desktop |

From `src/features/engage/routes.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/engage/people` | the people mentions can name |
| GET | `/api/engage/notifications` | the owner's notifications, newest first, after a scan of the share events |
| POST | `/api/engage/notifications/read` | { ids: string[] } or { all: true } |
| GET | `/api/engage/digest?hours=24` | the digest of a period (R3-59) |
| GET | `/api/engage/hub?days=90&own=1` | \| /hub/csv   the insights hub and its CSV (R3-55, R3-56, R4-44, R4-45) |
| GET | `/api/engage/activity?from=&to=` | \| /activity/csv   the activity log (R4-43) |
| GET | `/api/engage/history` | recently watched (R4-20) |

From `src/features/extension/gate.ts`:

| method | path | what it does |
|---|---|---|
| POST | `/api/extension/pair` | { code, name, browser } -> { token, browser }   (no token: the code is the proof) |

From `src/features/extension/index.ts`:

| method | path | what it does |
|---|---|---|
| POST | `/api/extension/code` | a one-time pairing code { code, pairing: "<port>-ABCD-EFGH", expiresAt } |
| GET | `/api/extension/browsers` | the paired browsers (never their tokens) |
| DELETE | `/api/extension/browsers/:id` | revoke one: its token stops working at once |
| GET | `/api/extension/recordings/:id/bugreport` | { bugReport \| null, summary }: the take's console, failed requests and device (Bug report mode) |
| DELETE | `/api/extension/recordings/:id/bugreport` | forget it (the recording stays) |

From `src/features/integrations/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/integrations` | connections (secrets redacted), webhooks, recent deliveries, SDK state |
| PUT | `/api/integrations/services/:service` | save a service's fields (empty secret fields keep the saved value) |
| DELETE | `/api/integrations/services/:service` | disconnect a service |
| POST | `/api/integrations/services/:service/test` | check the connection (a test message for Slack and Teams) |
| PUT | `/api/integrations/options` | { previews, publicBase } |
| POST | `/api/integrations/webhooks` | { label, url, events } -> the webhook with its secret (shown once) |
| DELETE | `/api/integrations/webhooks/:id` | remove a webhook |
| POST | `/api/integrations/webhooks/:id/test` | a signed test delivery |
| POST | `/api/integrations/events` | { event: shared\|viewed\|commented, recording, data } for webhooks |
| GET | `/api/integrations/targets/:recording` | email, Gmail, social, new-issue and rich-link links for one recording |
| POST | `/api/integrations/send/:recording` | { to: slack\|teams\|jira\|linear\|github\|notion\|confluence, note, title } |
| GET | `/api/integrations/page/:recording` | ?format=md\|html, the recording as a page (a download) |
| GET | `/api/integrations/meetings` | upcoming meetings from the connected calendar |
| GET | `/api/integrations/cta-presets` | scheduling-link CTA presets (cta-presets.ts) |
| GET | `/api/integrations/sdk` | the recorder SDK listener: on, port, waiting pairings, paired pages |
| PUT | `/api/integrations/sdk` | { enabled, port } |
| POST | `/api/integrations/sdk/pairings/:id` | { approve } a page's pairing request |
| DELETE | `/api/integrations/sdk/paired` | ?origin= forget a paired page |

From `src/features/library/routes.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/library` | everything the library view draws in one answer |
| GET | `/api/library/search?q=&trash=1` | search (title, tags, folders, spaces, chapters, summary, transcript, comments) |
| POST | `/api/library/folders` | { name, parentId?, spaceId? } |
| PATCH | `/api/library/folders/:id` | { name?, parentId? (null: to the top) } |
| DELETE | `/api/library/folders/:id` | its recordings go back to the top |
| POST | `/api/library/spaces` | { name, visibility, kind, syncPath? } |
| PATCH | `/api/library/spaces/:id` | { by, name?, archived?, visibility?, members?, admins? } |
| DELETE | `/api/library/spaces/:id?by=` | admins only |
| POST | `/api/library/spaces/:id/sync` | a synced space with its team folder |
| POST | `/api/library/place` | { ids, folderId?, spaceId?, mode: move \| add } |
| POST | `/api/library/unshare` | { ids, spaceId } |
| POST | `/api/library/tags` | { ids, add, remove? } |
| PUT | `/api/library/pins` | { tag, pinned } |
| POST | `/api/library/archive` | { ids, archived } |
| POST | `/api/library/trash` | \| restore     { ids } |
| POST | `/api/library/purge` | { ids? } (all of the Trash without ids) |
| POST | `/api/library/placement/:id` | { from } a duplicate (made by POST /api/edit/:id/duplicate) gets from's place |
| PUT | `/api/library/title/:id` | { title } through the one rename (src/mcp/tools.ts renameRecording) |
| GET | `/api/library/posters?ids=` | { posters: { id: mtimeMs } } which recordings have edit's edit-thumb.png |
| POST | `/api/library/playlists` | { name, description?, items? } |
| PATCH | `/api/library/playlists/:id` | { name?, description?, items?, add? } |
| DELETE | `/api/library/playlists/:id` |  |
| POST | `/api/library/history/:id` | a view in the player |
| DELETE | `/api/library/history` |  |
| PUT | `/api/library/settings` | { trashDays, watchFolders } |
| POST | `/api/library/import?name=&title=` | body = the video file (MP4, MOV, WebM, M4V, WMV, AVI) |
| POST | `/api/library/import-folder` | { path, recursive? } |
| GET | `/api/library/export.zip?ids=` | a zip of the recordings (all when ids is empty) |
| POST | `/api/library/export` | { dest, ids? } a folder copy |
| POST | `/api/library/transfer` | { ids, dataDir } move to another library |

From `src/features/phone/handler.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/phone/` | the phone page |
| GET | `/phone/<file>` | its scripts and icons (PAGE_FILES), the manifest |
| GET | `/phone/api/me` | { device, now, takes } or 401 |
| POST | `/phone/api/takes` | { mode, title? } -> a started take |
| GET | `/phone/api/takes/:id` | { now, state, tracks: [{ id, chunks, bytes, ended }] } (to resume) |
| POST | `/phone/api/takes/:id/control` | { action: pause \| resume \| stop } |
| POST | `/phone/api/takes/:id/tracks` | { kind, mime, startedAt, nonce } -> own track |
| POST | `/phone/api/takes/:id/tracks/:t/chunks` | ?seq=n, body = WebM bytes |
| POST | `/phone/api/takes/:id/tracks/:t/end` | { durationMs } |
| POST | `/phone/api/takes/:id/save` | { title, summary? } -> { id, title, durationMs } |
| POST | `/phone/api/takes/:id/discard` | remove the unsaved take |

From `src/features/phone/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/phone` | { enabled, links, codeLive, devices, fingerprint }  (behind the run's token) |

From `src/features/share/listener.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/` | the shares listed on this network, and those shared with a verified viewer |
| GET | `/v/:shareId[?t=&speed=&anon_email=]` | the share page (or its gate) |
| GET | `/e/:shareId[?autoplay=1&t=&muted=1&hide_title=1&speed=&hide_speed=1]` | the embeddable player |
| GET | `/oembed?url=&format=json&maxwidth=&maxheight=` | oEmbed for /v/ and /e/ links |
| GET | `/s/:file` | the page's script and styles (a fixed list) |
| GET | `/s-api/brand/logo` | the uploaded logo |
| GET | `/s-api/:shareId/brand.css` | the share's accent colour |
| GET | `/s-api/:shareId/media/:kind` | video \| poster \| gif \| captions.vtt \| chapters.vtt \| download |
| POST | `/s-api/:shareId/unlock` | { password } |
| POST | `/s-api/:shareId/identify` | { email } \| { skip: true }   (the email gate) |
| POST | `/s-api/:shareId/events` | a view event, appended to the recording's share-events.jsonl |
| POST | `/s-api/verify/start` | { shareId, email }   a one-time code the owner sees |
| POST | `/s-api/verify/finish` | { email, code } |
| GET | `/r/:secret` | engage's video request page (requestInfo; JSON when asked for JSON) |
| POST | `/r/:secret?durationMs=&note=&name=` | the requested recording, WebM (fulfilRequest) |
| GET | `/robots.txt` |  |

From `src/features/share/routes.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/share/settings` | { settings, listener, ffmpeg } |
| PUT | `/api/share/settings` | a partial settings object; turns the listener on or off |
| GET | `/api/share/shares[?q=]` | every share in the library, with links and views (the Shared list) |
| GET | `/api/share/recordings/:id` | this recording's share (or null), links, embed code, views |
| PUT | `/api/share/recordings/:id` | make or change the share (ShareInputSchema) |
| DELETE | `/api/share/recordings/:id` | stop sharing |
| GET | `/api/share/recordings/:id/codes` | one-time codes waiting for people (people shares) |
| POST | `/api/share/recordings/:id/make` | { what: poster \| gif \| mp4 } with FFmpeg |
| GET | `/api/share/recordings/:id/file/:what` | poster \| gif \| mp4 for the owner (download) |
| POST | `/api/share/recordings/:id/export` | { password? } the static page; returns its folder and zip |
| GET | `/api/share/recordings/:id/export.zip` |  |

From `src/features/studio/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/studio/state` | what the open studio is doing (the client reports it on every change) |
| PUT | `/api/studio/state` | { state, layout, target, quality, sessionId?, elapsedMs, ... } |
| GET | `/api/studio/unsaved` | takes that never became recordings (as GET /api/sessions?unsaved=1) |
| GET | `/api/studio/takes/:id` | the take's studio.json (layout, target, quality, trims, camera ranges) |
| PUT | `/api/studio/takes/:id` | { layout, target, quality, systemAudio, region?, canvas?, composedCamera } |
| POST | `/api/studio/takes/:id/trims` | { lengthMs }  Live Rewind: drop the last lengthMs (kept, skipped in playback) |
| DELETE | `/api/studio/takes/:id/trims` | restore every trimmed range |
| GET | `/api/studio/takes/:id/preview` | the take's lead track as written so far (Live Rewind's look back; ?token=) |
| POST | `/api/studio/takes/:id/camera` | { on }  the camera turned on or off now, on the take's timeline |
| GET | `/api/studio/screenshots` | the screenshots, newest first |
| POST | `/api/studio/screenshots?title=&source=` | body = PNG bytes -> the screenshot |
| GET | `/api/studio/screenshots/:id` | one screenshot's details |
| GET | `/api/studio/screenshots/:id/image` | the PNG (?token= for <img>) |
| PATCH | `/api/studio/screenshots/:id` | { title } |
| DELETE | `/api/studio/screenshots/:id` |  |

From `src/features/transcripts/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/transcripts/status` | engine, FFmpeg, models, settings, languages, translator, jobs |
| PUT | `/api/transcripts/settings` | { auto?, model?, language? } |
| POST | `/api/transcripts/models/:name` | download a model (opt-in, checksum-verified) -> job |
| GET | `/api/transcripts/search?q=` | [{ id, title, hits: [{ startMs, text }] }] |
| GET | `/api/transcripts/:id` | { transcript, job, hidden } (transcript null when there is none) |
| PUT | `/api/transcripts/:id` | { words, language? } a corrected transcript |
| DELETE | `/api/transcripts/:id` | remove the transcript and its files |
| POST | `/api/transcripts/:id/transcribe` | { language?, model?, replace? } -> job |
| GET | `/api/transcripts/:id/job` | the job's state and progress |
| POST | `/api/transcripts/:id/import` | { text, format? } a VTT, SRT or TXT file, or pasted text |
| POST | `/api/transcripts/:id/translate` | { to } captions in another language |
| PUT | `/api/transcripts/:id/visibility` | { hidden } hide the transcript from viewers |

From `src/features/workspace/index.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/api/workspace/profiles` | the profiles, which is active (opens next) and which is read now |
| POST | `/api/workspace/profiles` | { name, dir? } add one (a new or existing folder) |
| PATCH | `/api/workspace/profiles/:id` | { name } |
| DELETE | `/api/workspace/profiles/:id` | take it off the list (its folder stays) |
| POST | `/api/workspace/profiles/:id/switch` | remember it as active; { restart } says the app must reopen |
| POST | `/api/workspace/transfer` | { ids, to } move recordings to another profile |
| GET | `/api/workspace/people` | people and groups |
| POST | `/api/workspace/people` | { name, email, groups? } |
| POST | `/api/workspace/people/import` | { format: csv\|vcard, text } |
| PATCH | `/api/workspace/people/:id` | { name?, groups?, active? } |
| DELETE | `/api/workspace/people/:id?confirm=EMAIL` | deactivated people only |
| POST | `/api/workspace/groups` | { name };  DELETE /api/workspace/groups/:id |
| GET | `/api/workspace/activity?action=&actor=&since=&until=&limit=` | newest first;  GET /api/workspace/activity.csv |
| GET | `/api/workspace/insights` | counts, storage per profile, largest, per month; and usage |
| GET | `/api/workspace/retention?dry=1` | what a sweep would do;  POST /api/workspace/retention/sweep |
| GET | `/api/workspace/trash` | POST /api/workspace/trash/:id/restore |
| POST | `/api/workspace/archive/:id` | { archived } |
| GET | `/api/workspace/privacy` | the data folder's mode and any loose file |

## The guest listener

HTTPS on the local network, on only while guests are turned on in the studio. A guest pairs with a six-digit code
and then carries a device cookie; it has no access to the token or to the routes above.

From `src/guests/server.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/` | the guest page (and its scripts) |
| POST | `/api/pair` | { code, name } -> device cookie |
| GET | `/api/room?status=` | check in; { now, me, session } |
| GET | `/api/rtc?after=n` |  |
| POST | `/api/rtc` | signalling with the host |
| POST | `/api/tracks?session=` | { kind, mime, startedAt } -> own track |
| POST | `/api/tracks/:t/chunks?session=&seq=n` |  |
| POST | `/api/tracks/:t/end?session=` | { durationMs } |

## The recorder SDK listener

On 127.0.0.1, on only while Settings, Integrations, Recorder SDK is on (port 8774 by default). A web page pairs with a
code the person approves in FormRec and then uses a key bound to its origin. See docs/integrations.md.

From `src/features/integrations/sdk.ts`:

| method | path | what it does |
|---|---|---|
| GET | `/formrec-sdk.js` | /formrec-embed.js   the two scripts (fixed names, from the client folder) |
| GET | `/status` | { formrec, paired } (paired: the Bearer key is valid for this Origin) |
| POST | `/pair` | { name }                 a pairing request from the page's Origin: { pairing, code } |
| GET | `/pair/:pairing` | { status }, and once approved { key } (given out once) |
| POST | `/recordings?title=&durationMs=` | body = the page's webm, Bearer key, same Origin; { id, player } |

## MCP

The same library is available to agents over MCP (`formrec mcp`): the `formrec_*` tools, listed with their inputs
by any MCP client (`tools/list`).
