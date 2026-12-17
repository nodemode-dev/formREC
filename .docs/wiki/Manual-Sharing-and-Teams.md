# Sharing and Teams

A share link works on this network by default. To reach anyone on the internet, run a relay or start a tunnel; the share dialog then shows the public link first. Viewers comment, react and reply; you see who watched and how far. For a team, FormREC adds people, roles, spaces, single sign-on and a library several computers share through one relay.

## Share a recording

1. Open the recording's menu, **Share**.
2. Choose who can watch: anyone with the link, a password, named people, or your company's domain. Viewers can sign in with a magic link or your identity provider (Preferences, Viewer sign-in).
3. Set expiry, an email gate, whether downloads are allowed, branding, a recommended speed, and the quality (360p to 4K).
4. Copy the link, or the embed code, or a GIF for email.

The viewer page has the same player as the app: speed, captions, transcript, chapters, theatre, picture in picture and the player keys.

## Public links

| Way | How |
| --- | --- |
| A relay you run | `formrec relay` is a small server you deploy (Cloud Run, a VPS, or the Dockerfile in `relay/`). In Preferences, **Relay**, paste its address and the enrollment code it printed, then choose "Publish to the relay" when you share. Your computer stays the source of truth: it pushes only what a share page reads, signed with its own key, and pulls back the views, comments and replies. With a seal key everything the relay keeps is sealed at rest |
| A tunnel, no server | Preferences, **Public link** starts a Cloudflare quick tunnel (or your named tunnel, Tailscale Funnel or ngrok) to a share-only server on 127.0.0.1:8776. Links work while this computer is on |

Either way the public server answers the share routes only, never the library or the API. `docs/relay.md` has the deployment detail.

## Engagement

| Where | What |
| --- | --- |
| Player, Comments | timestamped comments with threads, mentions, reactions and resolving; recorded replies |
| Player, Tasks and Buttons | tasks; call-to-action buttons on the share page |
| Player, Insights | views, completion, a heatmap, CSV |
| Sidebar, Insights | the same across every recording |
| Sidebar, Notifications | new comments, replies, views; a daily digest (Preferences, Notifications) |
| Sidebar, Shared | recordings others shared with you |
| Video requests | ask someone to record a reply |

Invitations, notifications and digests go out through your own account: Preferences, **Email** (SMTP, Gmail or Microsoft 365).

## Meetings

The sidebar's **Meetings** lists your calendar meetings and what the meeting notetaker recorded. Preferences, Meetings sets them up. Zoom cloud recordings (by hand or as they appear, with their transcript and chat) are imported from Preferences, Integrations, Zoom.

## People and teams

| Preferences section | What it holds |
| --- | --- |
| Profiles | workspaces you switch between live in the same window |
| People | people and groups |
| Roles and seats | owner, admin, creator and viewer roles, seats, invitations, hand-over when someone leaves |
| Policies | what members may do |
| Branding | logo and colours for share pages |
| Activity | the activity log |
| Privacy and security | privacy defaults and retention |
| SSO and provisioning | SAML 2.0 or OpenID Connect (Okta, Microsoft Entra, Google Workspace or any other), and SCIM 2.0 on the relay |
| Team library | team spaces several FormREC installs share through one relay, with conflicted copies instead of lost edits |
| Analytics export | sending viewer data to your own warehouse |

## Integrations

Twelve apps open and post your recordings where you work: Slack, Google (Gmail, Docs, Slides, Calendar), Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md and Figma, plus Teams messages, Confluence pages and signed webhooks (Zapier, Make, n8n). Set them up in Preferences, **Integrations**. Several need the vendor's approval to install and have not been run against the live vendor; `docs/integrations.md` and `docs/LOOM_PARITY.md` say which.

## On Android

The Android app's engine answers only the library, media, screen takes, effects, the editor, transcripts and Ask; anything else, sharing, comments, the relay, the tunnel and team settings included, answers "This is not on Android: FormREC's desktop app has it." On Android, File, Save to This Device puts the recording in a folder you choose ([[Manual-Android-and-Touch]]).

## Related

[[User-Manual]] · [[Manual-Settings]] · [[Sharing-and-Relay]]
