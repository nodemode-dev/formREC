# FormREC for Figma and FigJam

A plugin that lists your shared recordings and puts a recording on the canvas: one frame per step, in a row with auto
layout, each with the step's picture, its title and its timestamped link (`?t=1m20s`). "Insert player link" adds the
recording's link (FigJam embeds it through the page's oEmbed tags; Figma gets a text layer that is a hyperlink).

## Install (development import)

1. In Settings, Apps, Figma, set a plugin token (20 or more random characters; one per designer, one per line). The
   public server (relay or tunnel) must be running: the plugin talks to `https://<public>/apps/figma/...`.
2. In `manifest.json` replace `https://relay.example.com` in `networkAccess.allowedDomains` with your public origin
   (https://developers.figma.com/docs/plugins/manifest/: unlisted domains are blocked). `devAllowedDomains` is only for
   a local server.
3. Compile: `npx tsc -p apps/figma` writes `code.js` (a compiled copy is committed). `ui.html` is one file with its
   script inline, because Figma loads a single HTML file.
4. In the Figma desktop app: Plugins, Development, Import plugin from manifest, and pick `apps/figma/manifest.json`.
   Publishing to the Community needs Figma's review and a plugin `id` assigned by Figma; the `id` here is a placeholder.
5. Run the plugin, enter your public address and token once (Figma remembers them with `clientStorage`), Load
   recordings, pick one, Place steps as frames.

## What the server half serves (`src/apps/figma.ts`)

- `GET /apps/figma/recent`: shared recordings, newest first.
- `GET /apps/figma/frames/<shareId>`: the steps (chapters, or one step for a recording without), each with its
  timestamped link and the address of its picture.
- `GET /apps/figma/frames/<shareId>/<n>.png`: step n as a PNG, cut by FFmpeg from the share's video
  (`src/features/ai/figma.ts`, the same frames as the "Frames for Figma" zip).

All need `Authorization: Bearer <token>`. Responses allow any origin because a plugin UI has a null origin
(https://developers.figma.com/docs/plugins/making-network-requests/). Shares with hidden previews are refused (403).
Images are PNG, at most 1920 px wide, inside Figma's 4096 px limit for `createImage`.
