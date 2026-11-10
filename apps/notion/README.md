# FormRec for Notion

Two separate things, with different approval needs.

## 1. Pages that play (works today, no approval)

Settings, Integrations, Notion connects an internal Notion connection (a token and a parent page the person shared with
it). "Send to Notion" then creates a page whose first block is an `embed` block pointing at the share's player,
`https://<public>/e/<shareId>`, so the page plays the recording inline (embed block:
https://developers.notion.com/reference/block). Below it come the link, the poster, the summary and the chapters.
A share link pasted on its own line in Notion also becomes a player, because Notion reads the page's oEmbed and Open
Graph video tags (see `apps/oembed/INSTALL.md`).

## 2. Link Preview (unfurl) (needs Notion's approval)

Notion's documentation (https://developers.notion.com/guides/link-previews/introduction) says Link Previews are offered
for "selected partner services": a pasted URL that matches the service's Link Preview settings starts an OAuth 2.0
sign-in, then Notion shows an excerpt rendered from an array of unfurl attribute objects
(https://developers.notion.com/reference/unfurl-attribute-object). `src/apps/notion.ts` builds that array for a share
(`title` and `dev`, which the reference requires, plus the length as `plain_text` in section `primary`, the summary in
`body`, the poster as an `embed` `image`, and the player as an `embed` `html` iframe, or an `embed` `video` when the
share allows downloads), and answers behind a standard OAuth 2.0 authorization-code flow:

| Path (under `/apps/notion/`) | What it does |
| --- | --- |
| `unfurl?url=<share link>` | the attributes, for a bearer token from the token endpoint |
| `oauth/authorize` | checks client id and exact redirect URI, redirects with a one-time code |
| `oauth/token` | trades the code for an access token (client secret checked in constant time) |
| `preview-deleted` | acknowledges a deleted preview |

What Notion's public documentation does not publish, and so what only Notion's partner process can supply:

- how to register a Link Preview connection at all (there is no self-serve screen; the Help Centre guide is
  https://www.notion.com/help/guides/notion-api-link-previews-feature);
- the URL patterns Notion matches, the callback paths, the request body it sends to unfurl, and the token exchange it
  performs. The paths above are FormRec's own and the unfurl reply wraps the attribute array as `{"attributes": [...]}`;
  Notion may ask for the bare array or other paths, and those are small changes in `src/apps/notion.ts`.

To apply: contact Notion's partnerships team with this folder's `integration.json` (a description for people, not a
file Notion reads), a public relay hostname, and a sample share link. Then set the client id, client secret and the
redirect URI Notion gives you in Settings, Apps, Notion.

`unfurl` never shows more than a link does: a share whose previews are hidden (password, people, expired) returns the
generic title "A FormRec recording" and no picture, summary or player.
