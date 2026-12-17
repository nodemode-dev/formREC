# Settings

Every setting is in one Preferences window. Open it with FormREC, Preferences... or File, Preferences..., Ctrl+, (Cmd+, on a Mac), the sidebar's Settings, the gear, or Home's Preferences menu. The section list runs down the left: FormREC's own sections first, then each feature's, then About.

## FormREC's own sections

| Section | Settings |
| --- | --- |
| Appearance | **Theme** (Match the System, Dark, Light) and **All themes** (FORM-DARK, AMOLED Black, NodeMode Dark, GitHub Dark, Midnight Blue, Forest, Ember, Violet Haze, Slate, Mono Ink, Deep Ocean, Rose Noir, Terminal Green, High Contrast, Graphite, Dusk, Fjord, Aurora, and the light Sand, Paper, Mist, Sage and Blossom); **Accent** (FormREC Violet first, then Orange, Amber, Green, Teal, Sky, Violet, Pink); **Interface size** (presets from 75 to 150%) and **Custom size** (50 to 200%); **Titlebar** (Linux: FormREC's own, or the desktop's with the menus in a row under it); **Applications menu** (Linux AppImage: add FormREC to the desktop's menu) |
| General | **Default mode** (the layout a new take starts in); **Tracks** |
| Library | **Data folder**; **Recordings** |
| Guests | **Guests** (how guests join), **Guest port** (8771 by default), **Paired devices** |
| Agents | **Show the agent dock**; **Outside agents** and **Always allowed**; **Runs** (the FormREC app when it is installed, else this Node); the lines for Claude Code, Codex, Cursor, Claude Desktop and VS Code; **Over HTTP** (Endpoint, MCP token, Player links); **Through the relay** (Reach this computer, Relay MCP address, Your email on the relay, What the bridge offers, Never offer these tools, Connected remote agents) |
| About | the version, **Licence**, **Source**, third-party notices |

A new window starts on FORM-DARK with the FormREC Violet accent; a choice you already made is kept. The title bar's theme button switches between light and dark.

## Feature sections

| Section | What it holds |
| --- | --- |
| Studio | **Countdown** (Off, 3, 5 or 10 seconds), **Time limit** (No limit, 5, 15, 30 minutes, 1 hour), **Two-hour check-in**, **Hide the controls while recording** |
| Effects | camera and microphone effects defaults |
| Transcripts | the speech model, **Transcribe automatically** |
| Sharing | defaults for share links |
| Viewer sign-in | magic links or your identity provider for viewers |
| Public link | the tunnel: Cloudflare quick tunnel, a named tunnel, Tailscale Funnel or ngrok |
| Relay | the relay's address and enrollment code |
| SSO and provisioning | SAML 2.0, OpenID Connect, SCIM 2.0 |
| AI | the language model provider, key, model, the Assistant switch, search by meaning ([[Manual-Transcripts-and-AI]]) |
| Editing | what the editor found: FFmpeg (and whether captions can be burnt in), the voice that replaces a mistake's speech, the RNNoise model. Editing never changes a recorded file: edits are versions, exports are new files |
| Notifications | what you are told about, the daily digest |
| Avatar | the AI avatar and its speech service |
| Voice | Kokoro voice-over: set up once, the voice |
| Email | SMTP, Gmail or Microsoft 365 for invitations and notifications |
| Integrations | the twelve apps, Teams, Confluence, webhooks, Zoom |
| Profiles | workspaces, switched live in the same window |
| Phone | a phone on the same Wi-Fi as a recording source |
| Browser extension | pairing the browser extension |
| People, Roles and seats, Policies, Branding, Activity, Privacy and security | the team settings ([[Manual-Sharing-and-Teams]]) |
| Meetings | the calendar and the notetaker |
| Redaction | the cover agent walkthroughs draw over secrets (also `formrec record --no-redact`) |
| Analytics export | viewer data to your own warehouse |
| Trash and imports | **Empty the Trash after** (days; 0 keeps everything until you empty it), **Watched folders** |
| Team library | team spaces shared through a relay |
| Desktop app | desktop only: **Camera bubble**, **Recording controls**, **Highlight clicks**, **Keep a click log**, **Zoom to clicks**, **Display**, **Hide desktop clutter**, **Do not disturb**, **Shortcuts**, **Command line**, **Notifications** ([[Manual-Desktop-App]]) |

## Steps: change the theme

1. Preferences, Appearance.
2. Pick a theme under Theme or All themes, and an Accent. It applies at once, before the next window draws.

Or View, Theme in the menu bar.

## Steps: change the size of everything

View, Zoom In (Ctrl+=), Zoom Out (Ctrl+-) or Actual Size (Ctrl+0), or Preferences, Appearance, Interface size. The desktop app uses the window's own page zoom, so text stays sharp.

## Related

[[User-Manual]] · [[Manual-Keyboard-Shortcuts]] · [[Manual-Desktop-App]]
