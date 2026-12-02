# Install FormREC for Slack

This is the half of the Slack app that lives in Slack. The other half runs inside FormREC and answers Slack at
`https://<relay>/apps/slack/...`. Nothing here sends a recording to Slack: Slack asks your relay for the player
and the poster when somebody pastes a link.

## You need

- FormREC with a public address: the relay set up in Settings, Sharing, or the share listener while it is
  reachable from the internet. Its host name is called `<relay>` below.
- Permission to add apps in your Slack workspace.

## Steps

1. Open `manifest.yaml` and replace all six `RELAY.EXAMPLE.COM` with `<relay>` (host only, no `https://`). It is
   used for the five request URLs, the OAuth redirect and `unfurl_domains`. The unfurl domain must be the host the
   share links and `/e/` players are served from: Slack plays a video block only from a domain in that list.
2. Go to https://api.slack.com/apps, Create New App, From a manifest, pick the workspace, paste the file, Create.
3. Slack asks to verify the events URL. FormREC must already be running with the Slack fields filled (next step),
   so do step 4 first if the check fails, then Save again under Event Subscriptions.
4. In the app's Basic Information, App Credentials, copy the Client ID, Client secret and Signing secret into
   FormREC, Settings, Integrations, Slack. The Notification channel is optional (below).
5. Install: open `https://<relay>/apps/slack/install` in your browser and approve. FormREC keeps the bot token for
   your workspace on your computer, in the app's own state file, and the person who approves gets the direct messages.
6. Try it: paste a share link into a channel (the recording plays in Slack), type `/formrec` to pick a recent
   share, `/formrec <link>` to post one, `/formrec record` for the recorder link, and open the app's Home tab.

## Notifications

When somebody watches, comments on, reacts to or replies to a shared recording, the installing person gets a
Slack direct message from the app with the comment and a link at that moment in the recording. To send them to a
channel instead, put its channel ID (Slack: channel details, bottom of the About tab, looks like `C0123456789`)
in Notification channel, and invite the app to the channel (`/invite @FormREC`; a workspace that installed the app
before 0.11.0 shows the bot as `@FormRec` until the manifest is applied again, and either name invites the same bot).

## What each scope is for

| Scope | Used for |
| --- | --- |
| `links:read` | the `link_shared` event, when a link on your domain is pasted |
| `links:write` | `chat.unfurl`, the preview of a pasted link |
| `links.embed:write` | the video block that plays the recording inside Slack |
| `commands` | the `/formrec` slash command |
| `chat:write` | notification messages |
| `im:write` | `conversations.open`, to message the installing person directly |

Recordings with a password, or a workspace with previews off, unfurl as the plain link only: no title, no picture,
no player.

## Documentation relied on

- App manifest: https://docs.slack.dev/reference/app-manifest/
- Video block: https://docs.slack.dev/reference/block-kit/blocks/video-block
- `chat.unfurl`: https://docs.slack.dev/reference/methods/chat.unfurl/
- Verifying requests: https://docs.slack.dev/authentication/verifying-requests-from-slack/
- Installing with OAuth: https://docs.slack.dev/authentication/installing-with-oauth/
