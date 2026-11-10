# FormRec for form.md

form.md is the Form family's workspace: pages, databases and realtime editing for people and agents, one Go binary
with its web client embedded (default address `http://127.0.0.1:8750`). FormRec publishes a recording to it as a page.
Nothing is installed inside form.md; this folder is the guide, and `integration.json` describes the connection.

## 1. Publish to form.md (Settings, Integrations, form.md)

1. In form.md, open Account settings, API tokens, and make a personal API token that can write (`fmd_...`).
2. In FormRec, Settings, Integrations, form.md: enter form.md's address, paste the token (it is kept in your data
   folder, `integrations/connections.json`, readable only by you, and never shown again in full), press **Load
   workspaces**, choose the workspace, optionally paste a page link to put recordings under, and Save. **Test** checks
   that the token signs in, may write, and sees the workspace and the parent page.
3. A recording's **Send to** menu, `POST /api/integrations/send/<recording>` `{ "to": "formmd" }` and the MCP tool
   `formrec_export_page` with `publish: "formmd"` make the page and return its link. Publishing the same recording
   again replaces the body of the same page (FormRec keeps the page id in the recording's folder, `formmd.json`); if
   the page was deleted in form.md a new one is made.

The address may be `https` anywhere, or `http` on this computer or the local network (loopback, private and
link-local addresses, `.local` names). A token sent over plain http crosses the network unencrypted: use https
beyond your own computer.

What FormRec calls (form.md serves the reference at `/api/docs`):

| Call | Why |
|---|---|
| `GET /api/me` | who the token is, its scope and the workspaces it may use |
| `POST /api/pages` `{ workspace_id, parent_id?, title, kind: "doc" }` | makes the page, titled by the recording |
| `PATCH /api/pages/{id}` `{ title }` | keeps the title in step on a second publish |
| `PUT /api/pages/{id}/markdown` `{ markdown, mode: "replace" }` | writes the body |

The body is Markdown: the share link alone on the first line (`<https://...>`), the length and date, **Summary**,
**Chapters** (each a link to the share page at its time, `?t=1m20s`), **Tasks** (a task list, from the AI feature)
and, if you chose it, **Transcript** (each segment a timestamped link).

## 2. What form.md shows for the link

form.md turns a link on its own line into a **bookmark card** (a Markdown line `<url>` becomes a `bookmark` block), and
its editor fills the card with the page's title, description, picture and site name from the link's Open Graph tags
(`og:title`, `og:description`, `og:image`, `og:site_name`, falling back to `twitter:*` and `<title>`) through its own
unfurler. Two limits come from form.md, not from FormRec:

- The unfurler refuses loopback and private addresses unless form.md runs with `FORMMD_FETCH_PRIVATE=1`. A share link
  that only opens on this computer or the local network stays a plain card with the address; a share through the
  relay or the tunnel (Settings, Sharing) gets the full card.
- A card is a link, not a player. form.md embeds only the providers it knows (YouTube, Vimeo, Loom and others), or a
  page that allows framing when the person chooses Embed for a pasted `https` link in the editor; Markdown cannot
  ask for that. FormRec's player page (`/e/<id>`) allows framing, so Embed in the editor can play it inline.

## 3. This server's half (`/apps/formmd/...`)

The public server (the relay, or the share listener while it is reachable) answers two read-only routes for a share link,
showing only what the share's privacy allows:

- `GET /apps/formmd/card?url=<share link>`: the card as JSON (`title`, `description`, `site`, `image`, `embedUrl`).
- `GET /apps/formmd/markdown?url=<share link>`: the page body as `text/markdown`, for form.md's import or an agent that
  writes it with `PUT /api/pages/{id}/markdown`.
