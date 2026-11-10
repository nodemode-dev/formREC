# Integrations

FormRec is local, so it does not install apps inside other products the way Loom does. It sends a recording to the
tools people work in through each tool's own public door: an incoming webhook, a REST API with a token you create, or
a link that opens the tool with the recording filled in. Everything is set up in Settings, Integrations, and used
from the player's Send to menu or by an agent over MCP.

Tokens and webhook links are kept in `<data>/integrations/connections.json` (file 0600, folder 0700). They are never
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
| GitLab | simplified: no token is kept | a prefilled `-/issues/new` page |
| Notion | `POST /v1/pages` under a page shared with your integration: an embed block with the link, the poster, the summary and the chapters | Download Markdown, paste the link on its own line |
| Confluence Cloud | `POST /wiki/rest/api/content` in a space (storage format) | Download HTML or Markdown |
| Email | your mail app (`mailto:`) or Gmail's compose page, with the link, the summary, the chapters and the poster or GIF link; Copy as rich link pastes the poster linked to the recording into a rich mail editor | FormRec does not send mail itself (no SMTP) |
| LinkedIn, X, Facebook | their share intents with the link | |
| Salesforce, HubSpot, Zendesk, Intercom | simplified: Copy as rich link (HTML with the poster, or Markdown) into a record, ticket or conversation, and outgoing webhooks for their workflow tools. No engagement sync. | |
| Google Docs, Slides, Chat | simplified: the share page's Open Graph tags give link previews; no Workspace add-on (no smart chip with a summary) | |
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
`#/record?mode=audio&meeting=<id>`. With reminders turned on (a browser notification permission), FormRec reminds you
the number of minutes you chose before each meeting; the notification opens the Meeting mode. Loom sends a bot into the
call; FormRec records on your computer and joins nothing for you.

Recurring meetings: DAILY and WEEKLY rules (INTERVAL, COUNT, UNTIL, BYDAY) are expanded, with EXDATE; other rules show
their first date. Times with a TZID are read in this computer's time zone.

## Recorder SDK: a web page records itself into FormRec

Turn on Settings, Integrations, Recorder SDK. FormRec then listens on `http://127.0.0.1:8772` (this computer only)
for pages you pair. In your page:

```html
<script src="http://127.0.0.1:8772/formrec-sdk.js"></script>
<script>
  const rec = FormRec.recorder({ name: 'Acme admin', onCode: (code) => showCode(code), onState: (s) => console.log(s) })
  if (FormRec.isSupported()) {
    await rec.pair()                       // the first time: shows a code; approve the same code in FormRec Settings
    await rec.start({ audio: true })       // this tab first (Chrome, Edge), or a window or the screen; mic if asked
    // rec.pause(), rec.resume(), rec.cancel() to throw the take away
    const { id, player } = await rec.stop({ title: 'Checkout bug' })   // saved in your library
  }
</script>
```

Pairing: the page asks with its origin, shows a six-digit code, and you approve it in Settings when the codes match.
The page gets a key bound to its origin (kept in its localStorage; FormRec keeps only its hash). Uploads from another
origin, or without the key, are refused; Forget in Settings revokes a page. The listener serves the two scripts, the
pairing routes and the upload route only (see docs/api.md); it never sees the main server's token.

## Embedding a shared recording

Paste a share link on its own line in Notion, Trello, Medium, Slack or Teams: the share page's oEmbed and Open Graph
tags (the share feature) give the preview or player. Elsewhere, use an iframe:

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

`formrec-embed.js` is served by the recorder SDK listener and by FormRec itself (`/formrec-embed.js`); copy it next to
your share pages to host it. Messages between the page and the player: the player posts
`{ source: 'formrec-player', event, ms, durationMs }` to its parent (`ready`, `play`, `pause`, `timeupdate`,
`seeked`, `ended`); the SDK posts `{ source: 'formrec-embed', command: 'play' | 'pause' | 'seek', ms }` to the player.
The SDK reads only messages from its own iframe's window and origin.

## The local API

FormRec's whole API is documented in docs/api.md, generated from the code. Loom has no open API; FormRec's is the one
its own client uses, on this computer, behind the run's token.

## MCP tools

`formrec_integrations` (list, read only), `formrec_post_message` (Slack or Teams), `formrec_create_issue` (Jira,
Linear, GitHub, or a prefilled link without a token), `formrec_export_page` (Markdown, HTML, or publish to Notion or
Confluence), `formrec_share_links` (email, social, new-issue and rich links, read only), `formrec_webhook_test`,
`formrec_meetings` (read only).
