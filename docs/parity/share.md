# Share: Loom parity

FormRec is local, so "a public link" becomes two things. **On this network**: the share listener, HTTPS on its own port (8773 by default, Settings, Sharing), with the same self-signed certificate approach as the guest listener (`src/guests/tls.ts`), its own fixed routes and no access to the run's token, serving only shared recordings at unguessable links `/v/<shareId>` (22 random base64url characters). **Anywhere**: a self-contained static page the person hosts on any static host or their own domain, encrypted when a password is given.

Code: `src/features/share/` (`model.ts` formats, `store.ts` disk, `access.ts` who may watch, `listener.ts` the network listener, `page.ts` the page HTML, `content.ts` what a page shows, `export.ts` the static page and zip, `media.ts` FFmpeg posters, GIFs and MP4, `routes.ts` the owner API, `mcp.ts` the tools), `web/share.html`, `web/src/share-view.ts` (the viewer), `web/src/share-embed.ts` (embed helper), `web/src/features/share.ts` (owner side), `web/styles/share.css`.

Tests: `tests/share-listener.test.ts` (L), `tests/share-export.test.ts` (X), `tests/share-e2e.test.ts` (E, Chromium, screenshots).

| Row | Loom feature | What FormRec does | Where | Verified |
| --- | --- | --- | --- | --- |
| R3-01 | Auto copy link after recording | Setting "Copy link after saving": when the studio saves a take, the recording is shared with the defaults and its link copied to the clipboard (the browser may ask for the clipboard permission, as with Loom). | `web/src/features/share.ts` studioPlugins `share` onState('saved'); setting `autoCopy` | Settings field rendered in E `owner-settings-sharing.png`; the save path is the same `PUT /api/share/recordings/:id` tested in L. The clipboard write after a real studio save was not exercised in a test. |
| R3-02 | Share modal, Copy link, link settings | The player's Share action opens a modal: copy link, who can watch, password, people, domains, expiry, email gate, speed, accent, message, downloads, view counts, listing, branding, Save, Stop sharing. | `[data-share-open]`, `[data-share-modal]`, `[data-share-field]`, `[data-share-save]`, `[data-share-stop]` | E "the owner side" (`owner-share-modal.png`) |
| R3-03, R4-30 | Privacy levels | `link` (anyone with the link on this network), `password`, `people` (only listed emails or domains, who verify with a one-time code). "Open to workspace" is the link level on a network only the team can reach. | `ShareSchema.privacy`, `access.ts gateFor` | L "password shares...", "people shares..." |
| R3-04 | Share with specific people | Emails (and domains) on the share; the viewer asks for a code on the page, the owner sees it in the modal (`GET /api/share/recordings/:id/codes`) and gives it to them; `Access.events` `code` lets the integrations feature email it later. View access only: only the owner edits. A message is shown on the gate and page. | `/s-api/verify/start`, `/s-api/verify/finish`, `[data-share-codes]` | L "people shares verify an email with a one-time code" |
| R3-05 | Spaces, all-company space | "List on the network front page": link shares marked listed appear at the listener's `/`, the network's shared space. Separate spaces are the workspace feature's. | `Share.listed`, listener `frontPage`, `[data-sv-index="listed"]` | L (front page lists shared-with-you; listed path same code) |
| R3-06 | Shared with me | The listener's `/` shows "Shared with you": every people share that includes the viewer's verified email. | `[data-sv-index="mine"]` | L "people shares..." (front page assertion) |
| R3-07, R4-32 | Domain-based private links | Policy "Private email domains": people with those domains may watch every people share; each share can add domains too. | `PolicySchema.domains`, `Share.domains`, `access.ts mayWatch` | X helpers; L people test (email list path) |
| R3-08, R4-31 | Creator and workspace default privacy | Settings, Sharing, "Defaults for new links": privacy, email gate, expiry, speed, downloads, view counts. New shares start from them; each share overrides. | `DefaultsSchema`, `saveShare` | X MCP test (defaults applied), L |
| R3-09, R4-33 | Restrict public links by group | Policy "Link-only shares": you and agents, only you (agents over MCP are refused), or nobody. The local "groups" are the person and agents. | `PolicySchema.linkPrivacy`, `saveShare` | L "the policy can keep agents (or everyone)...", X MCP test (agent refused) |
| R3-10 | Password protection | scrypt-hashed password per share; the gate posts it, a 7-day HttpOnly Secure cookie unlocks. 10 tries a minute. Exports use the password to encrypt. | `/s-api/:id/unlock`, `store.ts hashPassword` | L "password shares need the password", E `share-gate.png` |
| R3-11, R4-34 | Link expiration | Default days for new links, per share "Expires" (1, 7, 30, 90 days, never); expired links answer 410 and media 403. | `Share.expiresAt`, `expired()` | L "expired and stopped links stop working" |
| R3-12 | Request or require email | Per share Off, Ask (skippable) or Require; the email goes into each view event. | `requireEmail`, `/s-api/:id/identify` | L "the email gate asks or requires..." |
| R3-13 | anon_email parameter | `/v/<id>?anon_email=` names the viewer and skips the gate. | listener `sharePage` | L same test |
| R3-14 | Sign-in requirements | No accounts: link shares need nothing, password shares the password, people shares a verified email; comments and reactions get the viewer's email in their context. | `access.ts`, `mountEngage` ctx.viewer | L |
| R3-15, R3-61 | Branded player, remove branding | "Made with FormRec" footer, hidden by Settings "Hide FormRec branding" or per share. No sign-up prompt exists to show. | `[data-sv-made]`, `branding.hideBranding` | L "branding..." |
| R3-16 | Share at a timestamp | "Start at the current time" in the modal adds `t=1m20s`; `t=` accepts `80`, `80s`, `1m20s`, `1:20`. | `linkAt`, `parseTime` | X helpers, E (`?t=4s` starts at 4 s) |
| R3-17 | Share to social and Gmail | LinkedIn, X, Facebook, Gmail and email links built from the link (useful once the page is hosted at a public address). | `socialLinks`, `[data-share-social-link]` | X helpers |
| R3-19 | Embed: iframe, responsive or fixed | Responsive or fixed 640 x 360 iframe code; `/e/<id>` allows framing (`frame-ancestors *`), privacy still enforced. | `embedHtml`, `[data-share-embed]`, `/e/:id` | X, L oEmbed test (embed headers), E embed |
| R3-20 | Embed URL parameters | `autoplay=1`, `t=`, `muted=1`, `hide_title=1`, `speed=`, `hide_speed=1`. | listener `sharePage` boot, `page.ts` | E "the embed honours autoplay, muted and hide_title", L |
| R3-21 | Embed SDK and oEmbed | `GET /oembed?url=&format=json&maxwidth=` (the iframe always points at this listener, never at a host from the request); `<link rel="alternate" type="application/json+oembed">` on pages; `/s/share-embed.js` gives `embedUrl`, `oembed`, `linkReplace`. | listener `oembed`, `web/src/share-embed.ts` | L "oEmbed answers..." |
| R3-22, R3-23, R3-25 | Link unfurls (Slack, Google, apps) | Open Graph and Twitter tags, and oEmbed discovery, on every share page and export. Apps unfurl a network link only if they can reach it; a hosted export unfurls anywhere. | `page.ts headHtml` | L (og:title, oembed link), X (og:url on export) |
| R3-24, R4-36 | Private video previews | Policy "Previews of protected shares": off by default, so password and people shares show "A FormRec recording" with no title, picture or oEmbed (401). | `mayPreview` | L password test (oEmbed 401, poster 403, title absent) |
| R3-26 | GIF thumbnail for email | "Make GIF thumbnail" (FFmpeg: 4 s, 10 fps, 480 wide, own palette, looping) as `share-preview.gif`, served at `/s-api/:id/media/gif`; "Copy for email" gives the GIF linking to the page. | `media.ts makeGif`, `emailHtml`, `[data-share-make="gif"]` | X helpers (snippet). GIF making needs a real video and FFmpeg; not exercised in a test. |
| R3-27 | Custom thumbnail (edit's) | The share page and previews use edit's thumbnail (`edit-thumbnail*.png/jpg/webp`) when present, else a poster made by FFmpeg at share time. | `content.ts THUMB`, `mediaFiles` | Code path; edit's file name is assumed by pattern (see below). |
| R3-28, R4-56 | Download MP4 (creator) | "Make MP4" (FFmpeg H.264 and AAC) then Download MP4; without FFmpeg the original WebM downloads. | `media.ts makeMp4`, `/api/share/recordings/:id/file/mp4` | Code path; not exercised in a test (long transcode). |
| R3-29 | Viewer download permission | Per share "Viewers may download"; refused with 403 otherwise. | `/s-api/:id/media/download` | L "downloads follow the share and the policy" |
| R3-30 | Workspace-wide download disable | Policy "Allow downloads" off overrides every share. | `policy.downloads` | L same test |
| R3-31 | Speed with creator default | 0.5x to 2.5x (0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5); the share's recommended speed is selected and applied first; `speed=` overrides; `<` and `>` step it. | `[data-sv-speed]`, `Share.speed` | E (1.5x default, change to 2x), X `nextSpeed` |
| R3-32 | Keyboard shortcuts | K or Space play, J or Left back 6 s, L or Right forward 6 s, comma and period 1 s, F fullscreen, M mute, C captions, T theatre, P picture in picture, Up and Down volume. | `keyAction` | X, E (k, l, t) |
| R3-33 | Quality selection | Original or Smaller when edit made a proxy (`edit-proxy*.webm/mp4`); switching keeps the time. | `[data-sv-quality]`, `/s-api/:id/media/proxy` | Code path; no proxy in tests (edit's file). |
| R3-34 | Theatre mode | Widens the player to the page and moves the side panel under it. | `[data-sv-theatre]`, `.is-theatre` | E `share-page-theatre.png` |
| R3-35 | Fullscreen | F or the button; the stage goes fullscreen. | `[data-sv-full]` | E (button present); fullscreen itself is not observable headless. |
| R3-40 | Chapters navigation | Chapters panel, the current one marked, click to seek. | `[data-sv-chapter]` | E (click chapter seeks) |
| R3-41 | Summary below video | The recording's summary under the player (and in previews). | `[data-sv-summary]` | L, E screenshots |
| R3-60 | Logo and player colours | PNG logo (512 KB, checked) top left, a name, an accent colour (play button, progress, links) as a per-share stylesheet (no inline styles, CSP holds). | `/api/share/logo`, `/s-api/brand/logo`, `/s-api/:id/brand.css` | L "branding..." |
| R3-62 | Custom domains | Not offered by Loom. FormRec: "Where you host exported pages" gives exports their link, `og:url`, `og:image` and a `CNAME` file for static hosts that serve a custom domain from it. | `Settings.hostedAt`, `export.ts` | X "exports a page..." |
| R3-64 | Watch later (viewer side) | "Watch later" on the page keeps the link in this browser; the listener's `/` lists them, each with a calendar reminder for 9 AM the next day (`.ics`, Loom sends one reminder then). | `[data-sv-later]`, `[data-sv-later-list]`, `reminderIcs` | E (save, list, reminder), X |
| R3-65 | Picture in picture | Button and P key (`requestPictureInPicture`). | `[data-sv-pip]` | E (enabled in Chromium) |
| R3-66 | Global admin video view | The Shared list (`#/shared`, command `share.shared`): every share with who can watch (changeable in place), views, expiry, copy link, stop. | `[data-shared-row]`, `[data-shared-privacy]` | E `owner-shared-list.png`, L "lists shares..." |
| R3-67 | Search visibility | The Shared list and `formrec_shares` search titles (and people); share pages carry `noindex` (meta, `X-Robots-Tag`, `robots.txt`) so search engines never list them. | `GET /api/share/shares?q=`, listener headers | L (filter, noindex header) |
| R4-77 | Embed options | iframe code (responsive or fixed), oEmbed, GIF for email, the embed helper script. | see R3-19, R3-21, R3-26 | as above |

## Formats

- `<data>/recordings/<id>/share.json`: `ShareSchema` in `model.ts` (one link per recording; the password only as an scrypt hash).
- `<data>/share/settings.json`, `<data>/share/index.json` (shareId to recording), `<data>/share/listener.json` (the running listener's port and addresses, for the MCP process), `<data>/share/logo.png`, `<data>/share/exports/<id>/` and `<id>.zip`.
- `<data>/recordings/<id>/share-events.jsonl`: one JSON object per line, append only, 0600, capped at 20 MB. Fields: `type` (`view`, `play`, `pause`, `seek`, `progress`, `complete`, `speed`, `cta`, `download`), `atMs` (timeline position), `visit` (random per page load), `ts` (ISO time on the host), `shareId`, and when present `email`, `percent`, `speed`, `label` (a CTA's text). A view is counted once per visit. The engage feature reads this file for insights.

## Viewer page contract for the engage feature

- CTAs: `engage.json` in the recording's folder; `ctas` (or `cta`, `buttons`) array of `{ label | text, url | href }`; up to 4, http(s) only.
- Widgets: when `web/src/engage-widgets.ts` ships (built to `engage-widgets.js`), pages render `[data-sv-reactions]` and `[data-sv-comments]` (reserved heights) and call `mountComments(el, ctx)` and `mountReactions(el, ctx)`; `ctx` is `{ shareId, api, viewer, title, now(), seek(ms), play(), pause() }`. The listener serves it at `/s/engage-widgets.js`; any routes it needs on the listener would be a follow-up in `listener.ts`.

## Static export

`index.html`, `s/` (player, styles), `media/` (video, captions, chapters, poster), `data.json` (the text, chapters, transcript, CTAs). With a password: `data.enc`, `media/video.enc`, `media/captions.enc`, each the 12-byte IV then AES-256-GCM ciphertext and tag; the key is PBKDF2-SHA-256 (310,000 iterations, 16-byte salt in the page) of the password. The page holds nothing about the recording in clear. Media over 2 GB are refused for encryption (decrypted in memory). The zip is stored, not compressed; over 4 GB, use the folder.

## MCP tools

`formrec_share` (make or change, returns links, embed, views), `formrec_share_settings` (change an existing share), `formrec_shares` (list, read only), `formrec_share_export` (static page), `formrec_share_stop` (destructive). Agents are `by: "agent"` for the link-only policy.

## Layout shift

Chromium's layout-shift observer at 4x CPU throttling (`tests/share-e2e.test.ts`): share page 0, embed 0, gate 0; the player view with the Share action 0 for page elements (0.0014 in all, from the core player's native media controls, a shadow-DOM source with no page node, present without this feature's elements moving); the Shared list 0 for page elements. Captions on share pages are drawn in the page's own absolutely placed box, because Chromium's own cue box was measured moving (0.0996) when a cue showed before the picture's size was known.

## Not done or not verified

- Clipboard copy after a real studio save (R3-01), GIF and MP4 making with FFmpeg (R3-26, R3-28), quality switching with a real proxy (R3-33) and edit's thumbnail (R3-27) are implemented but not exercised by a test. Edit's proxy and thumbnail names are matched by the patterns `edit-proxy*.(webm|mp4)` and `edit-thumbnail*.(png|jpg|jpeg|webp)`; the edit agent's real names must match or `content.ts` needs a line.
- One-time codes are shown to the owner; emailing them is left to the integrations feature (`Access.events` `code`).
- Viewer sessions (password grants, verified emails) live in memory: restarting FormRec asks viewers again.
