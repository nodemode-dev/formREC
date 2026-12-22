# Integrations

FormREC reaches the tools people work in two ways. It sends a recording out through each tool's own public door: an
incoming webhook, a REST API with a token you create, or a link that opens the tool with the recording filled in. And
twelve apps run inside the other products (below), so a link pasted there previews, a comment becomes a notification,
a view reaches the CRM. Everything is set up in Settings, Integrations, and used from the player's Send to menu or by
an agent over MCP.

## Apps inside other products

Slack, Google Workspace, Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md and Figma each
have two halves. The half that runs inside the other product (a Slack app manifest, an Apps Script add-on, a Lightning
web component, a Figma plugin...) lives in `apps/<id>/` of the repository with an `INSTALL.md` (form.md and Figma: their
`README.md`); you install it there once. The server half (`src/apps/<id>.ts`) answers at `/apps/<id>/` on a public
address, because the other product has to call an HTTPS address:

- your relay, when one is connected (Settings, Relay), or
- the public link (the tunnel) while FormREC and the tunnel run. Nothing needs a relay for that: the apps work from this
  computer's own data while the tunnel is on, and stop when it stops.

Settings, Integrations, Apps lists the twelve in that order. Each has its description, install folder and guide, its
fields (a secret is write-only: the box stays empty and says `set` or `not set`), the address it will use and a status
(configured, reachable). Saving keeps the fields on this computer (`<data>/apps/<id>.json`, 0600, which the tunnel's
apps read) and, when a relay is connected, sends them to the relay with the signed `PUT /relay-api/apps/<id>`. If the
relay does not take them the fields are still kept here and Settings says so.

What the apps hear: a recording being shared (`shared`), a view, a progress mark or the end of a play (`viewed`; the
viewer is the verified email when the share page knows it, and the detail is the progress as `NN%`), and a comment,
reply or reaction made on the public pages (`commented`, `replied`, `reacted`, with the text and the moment in the
recording). A share that hides previews is only its link to every app: no title, picture or chapters. The relay and the
tunnel serve the marks at `/brand/` that the Linear app's attachments point at.

The apps' Settings status is also in the `formrec_integrations` tool (below).

Tokens and webhook links are kept in `<data>/integrations/connections.json` (sealed with AES-256-GCM, its key in
your config folder; file 0600, folder 0700). They are never
sent back to the client or to an agent in full: Settings shows `saved ...abcd`, and an empty secret field keeps the
saved value when you save other fields.

## What each service gets

| service | how | without a token |
|---|---|---|
| Slack | an incoming webhook: Block Kit message with the title as a link, the poster, the summary, the chapters and a Watch button | Copy link, Copy as rich link |
| Microsoft Teams | an incoming webhook or Workflow: an Adaptive Card with the same content | Copy link |
| Jira Cloud | REST v3 `POST /rest/api/3/issue` with your email and API token; the description is the ai feature's bug report (or the summary), the link and the chapters, in Atlassian Document Format | a prefilled Create Issue page |
| Linear | GraphQL `issueCreate` with a personal API key | a prefilled `linear.app/.../new` page |
| GitHub | REST `POST /repos/:owner/:repo/issues` with a token | a prefilled `issues/new` page |
| GitLab | a prefilled `-/issues/new` page (the GitLab app previews links inside GitLab) | the same page |
| form.md | the Form family workspace, with your personal API token: `POST /api/pages` makes a page titled by the recording and `PUT /api/pages/{id}/markdown` writes the share link on its own line (a bookmark card), the summary, the chapters as links into the share page, the tasks and, if you choose, the transcript; sending again replaces the body of the same page. With "Video in the page" set to the video itself, the share's MP4 goes up through `POST /api/files` and the page opens with it as a video block that plays in form.md (uploaded again only when the recording changed; over form.md's upload limit the page keeps the card and the status says why) | Download Markdown, paste the link on its own line |
| Confluence Cloud | `POST /wiki/rest/api/content` in a space (storage format) | Download HTML or Markdown |
| Email | your mail app (`mailto:`) or Gmail's compose page, with the link, the summary, the chapters and the poster or GIF link; Copy as rich link pastes the poster linked to the recording into a rich mail editor | FormREC does not send mail itself (no SMTP) |
| LinkedIn, X, Facebook | their share intents with the link | |
| Salesforce, HubSpot, Zendesk, Intercom | their apps (above); Copy as rich link (HTML with the poster, or Markdown) and outgoing webhooks also work for records, tickets and conversations | |
| Google Docs, Slides, Chat | the Google Workspace app (above); the share page's Open Graph tags give link previews everywhere else | |
| Calendly and other scheduling links | CTA presets (`src/features/integrations/cta-presets.ts`) for the engage feature's call to action | |

The text a message carries comes from the ai feature when it exists (`ai.json`: `summary`, `bugReport`, `title`),
else from the recording. The link is the share feature's link (`share.json`: `url`), else
`<public link base>/<id>/` when you set where you host share pages, else the player on this computer, which only
opens here (the menu and the MCP tools say so).

Show poster and summary (on by default) is the private-preview switch: off, messages and unfurls carry only the title
and the link.

## Webhooks (Zapier, Make, n8n, your server)

Add a webhook with the events it wants: `saved` (a recording was saved), `shared`, `viewed`, `commented` (announced
by the share and engage features). Each delivery is a JSON POST:

    X-FormRec-Event: saved
    X-FormRec-Delivery: 6f1c0a9e2b7d4c13
    X-FormRec-Timestamp: 1794300000
    X-FormRec-Signature: sha256=<hex>

    { "event": "saved", "delivery": "...", "at": "2026-11-10T09:00:00.000Z", "webhook": "wh-...",
      "data": { "recording": { "id": "...", "title": "...", "link": "...", "durationMs": 42000 } } }

The signature is HMAC-SHA256 of `<timestamp>.<raw body>` with the webhook's secret (shown once when you add it).
Check it in constant time and reject stamps older than five minutes:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'
function verify(secret, timestamp, body, signature) {
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`)
  const got = Buffer.from(signature)
  return want.length === got.length && timingSafeEqual(want, got)
}
```

A delivery that cannot connect, times out, or gets a 5xx or 429 is retried after 1, 5 and 30 seconds with the same
`X-FormRec-Delivery` (so a receiver can drop duplicates); a 4xx is not retried. Redirects are not followed. The last
50 deliveries are listed in Settings. Other features announce events with `announce('viewed', { ... })` from
`src/features/integrations/webhooks.ts`, or their client posts `{ event, recording, data }` to
`POST /api/integrations/events`.

## Meetings from a calendar

Add your calendar's iCalendar address (Google Calendar: Settings, your calendar, Secret address in iCal format;
Outlook: Publish a calendar, ICS link; any `webcal://` link) or an `.ics` file. `#/meetings` lists the next week's
meetings with their join link and a Record button that opens the studio's Meeting mode,
`#/record?mode=audio&meeting=<id>`. With reminders turned on (a browser notification permission), FormREC reminds you
the number of minutes you chose before each meeting; the notification opens the Meeting mode. Loom sends a bot into the
call; FormREC records on your computer and joins nothing for you.

Recurring meetings: DAILY and WEEKLY rules (INTERVAL, COUNT, UNTIL, BYDAY) are expanded, with EXDATE; other rules show
their first date. Times with a TZID are read in this computer's time zone.

## Recorder SDK: a web page records itself into FormREC

Turn on Settings, Integrations, Recorder SDK. FormREC then listens on `http://127.0.0.1:8774` (this computer only)
for pages you pair. In your page:

```html
<script src="http://127.0.0.1:8774/formrec-sdk.js"></script>
<script>
  const rec = FormRec.recorder({ name: 'Acme admin', onCode: (code) => showCode(code), onState: (s) => console.log(s) })
  if (FormRec.isSupported()) {
    await rec.pair()                       // the first time: shows a code; approve the same code in FormREC Settings
    await rec.start({ audio: true })       // this tab first (Chrome, Edge), or a window or the screen; mic if asked
    // rec.pause(), rec.resume(), rec.cancel() to throw the take away
    const { id, player } = await rec.stop({ title: 'Checkout bug' })   // saved in your library
  }
</script>
```

Pairing: the page asks with its origin, shows a six-digit code, and you approve it in Settings when the codes match.
The page gets a key bound to its origin (kept in its localStorage; FormREC keeps only its hash). Uploads from another
origin, or without the key, are refused; Forget in Settings revokes a page. The listener serves the two scripts, the
pairing routes and the upload route only (see docs/api.md); it never sees the main server's token.

## Embedding a shared recording

Paste a share link on its own line in Trello, Medium, Slack or Teams: the share page's oEmbed and Open Graph
tags (the share feature) give the preview or player. In form.md the same line becomes a bookmark card that shows the
title, summary and picture from the Open Graph tags (form.md fetches only public addresses unless it runs with
`FORMMD_FETCH_PRIVATE=1`; `apps/formmd/README.md` has the details). To have the page play the recording, choose
"Video in the page: the video itself" in Settings, Integrations, form.md: the page then carries a copy of the MP4 that
form.md plays, and views there are form.md's. Elsewhere, use an iframe:

```html
<iframe src="https://videos.example.com/<id>/?embed=1" style="width:100%;aspect-ratio:16/9;border:0"
        allow="fullscreen; picture-in-picture" allowfullscreen loading="lazy" title="Recording"></iframe>
```

or the embed SDK, which also gives the player's events:

```html
<script src="formrec-embed.js"></script>
<div id="demo"></div>
<script>
  const player = FormRec.embed(document.querySelector('#demo'), { url: 'https://videos.example.com/<id>/' })
  player.on('play', (e) => analytics('play', e.ms))
  player.on('timeupdate', (e) => progress(e.ms))
  player.on('ended', () => showNextStep())
  player.seek(30_000); player.play(); player.pause()
  FormRec.autoEmbed({ base: 'https://videos.example.com/' })   // every link to a recording becomes a player
</script>
```

`formrec-embed.js` is served by the recorder SDK listener and by FormREC itself (`/formrec-embed.js`); copy it next to
your share pages to host it. Messages between the page and the player: the player posts
`{ source: 'formrec-player', event, ms, durationMs }` to its parent (`ready`, `play`, `pause`, `timeupdate`,
`seeked`, `ended`); the SDK posts `{ source: 'formrec-embed', command: 'play' | 'pause' | 'seek', ms }` to the player.
The SDK reads only messages from its own iframe's window and origin.

## The local API

FormREC's whole API is documented in docs/api.md, generated from the code. Loom has no open API; FormREC's is the one
its own client uses, on this computer, behind the run's token.

## MCP tools

`formrec_integrations` (list, read only: the connected services, webhooks and the twelve apps with their install guide,
fields set, address and whether it answers), `formrec_post_message` (Slack or Teams), `formrec_create_issue` (Jira,
Linear, GitHub, or a prefilled link without a token), `formrec_export_page` (Markdown, HTML, or publish to form.md or
Confluence; `transcript` adds the transcript on form.md, and publishing again updates the same form.md page),
`formrec_share_links` (email, social, new-issue and rich links, read only), `formrec_webhook_test`,
`formrec_meetings` (read only).
