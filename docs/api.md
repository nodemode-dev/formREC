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
| GET | `/api/rtc?after=n` |  |
| POST | `/api/rtc` | the host's signalling |
| GET | `/api/guests` |  |
| PUT | `/api/guests` | the guest listener: state, { enabled } |
| POST | `/api/guests/code` | a one-time pairing code |
| DELETE | `/api/guests/devices/:id` | forget a paired device |
| POST | `/api/recordings/:id/formcut` | open the recording in FormCut |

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

On 127.0.0.1, on only while Settings, Integrations, Recorder SDK is on (port 8772 by default). A web page pairs with a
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
