# FormREC

FormREC records any app, website or desktop, for walkthroughs, podcasts and messages, by a person or by an agent. Every camera, screen and microphone records to its own track, uploaded in two-second chunks as it goes. Guests on the same Wi-Fi join with a six-digit code and record themselves at full quality. An agent can write a walkthrough of any website over MCP and FormREC records it headless, with captions, a cursor and chapters that can link to code. Around the recorder sit editing, local transcripts, AI outputs, share links through a relay or a tunnel you run, comments, a library with folders and spaces, twelve integration apps, and hand-offs to FormCut, FormEncoder and FormWav. A Node 22 server on 127.0.0.1 is the engine; a vanilla TypeScript window is the interface; a Tauri 2 shell wraps both as a desktop app; an Android app (from v0.15.0) records on the device with its own Kotlin engine.

**Current version:** v0.16.1 · **Stack:** Node 22 and TypeScript (server), vanilla TypeScript with no framework and no bundler (window), Rust and Tauri 2 (desktop shell), Kotlin (Android app), Playwright Chromium (headless recorder) · **Platforms:** macOS, Windows, Linux, web (browser, from a checkout), Android (in testing)

## Status at a glance

| Area | State |
| --- | --- |
| Studio, library, player, editing, transcripts, sharing, comments | Stable, released |
| Agent walkthroughs over MCP, the command line, the agent dock | Stable, released; the headless recorder needs Playwright's Chromium (Help, Install the Recorder Browser in the desktop app) |
| Desktop apps for macOS (Apple silicon, Intel), Windows x64, Linux x64 | Released by formcompiler; v0.15.1 is the newest release |
| Linux desktop app's microphone and camera | v0.9.0's CHANGELOG says the app now allows them; the README still calls it open. **Unverified** here |
| Relay, tunnel, SSO (SAML, OpenID Connect), SCIM | Working; the relay is a server you deploy yourself |
| Integration apps (Slack, Google, Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md, Figma) | Working as written; several need a vendor's approval to install and are **untested against the live vendor** (`docs/LOOM_PARITY.md` says which) |
| Android (Android 14 or later, arm64) | **In testing.** formcompiler's experimental Android job builds `formrec-0.15.1-android-arm64.apk` and the release index lists it; not checked on a physical device. Saves go through ACTION_CREATE_DOCUMENT. Guests, Live, agent walkthroughs, the MCP server and most editor tools are desktop only ([[Android]]) |
| Phone companion (`apps/android`, `apps/ios`) | Older apps that send a phone's screen to a FormREC on a computer. The tests build them; formcompiler's release does not (its Android extra builds `android/` only) |
| Windows arm64, Linux arm64 | **Not built** |

## Where to go

| Page | What it covers |
| --- | --- |
| [[User-Manual]] | The user manual: every menu, view, panel and shortcut, for people using FormREC |
| [[Manual-Home-and-Library]] | Home, the sidebar, the Library: folders, spaces, playlists, tags, Trash |
| [[Manual-Studio]] | Recording: layouts, sources, the Studio tools, marks, scripts, guests, live streaming |
| [[Manual-Player-and-Editing]] | The player, its panels, a recording's menu, the editor, exports, Open in FormCut |
| [[Manual-Transcripts-and-AI]] | Transcripts, captions, AI outputs, Ask your recordings, providers, voice-over |
| [[Manual-Sharing-and-Teams]] | Share links, the relay and the tunnel, comments, insights, notifications, meetings, people and roles |
| [[Manual-Walkthroughs-and-Agents]] | Agent walkthroughs, interactive demos, variants, the agent dock, connecting agents |
| [[Manual-Files-and-Export]] | What FormREC writes, `.frec` packages, export formats, imports |
| [[Manual-Settings]] | Every Preferences section |
| [[Manual-Keyboard-Shortcuts]] | Every shortcut |
| [[Manual-Desktop-App]] | The floating bubble and controls, the tray, system-wide shortcuts, the titlebar |
| [[Manual-Android-and-Touch]] | FormREC on Android |
| [[Getting-Started]] | Install, run in development, build, the desktop download and the APK |
| [[Architecture]] | How the server, the window, the shells, MCP, the relay and the apps fit together |
| [[Server]] | The loopback server, the store, the token and the routes |
| [[Window]] | The client: the shell, views, the menu bar, the registry, zero-flash rules |
| [[Feature-Modules]] | The feature contract on both sides and the list of features |
| [[Studio-and-Guests]] | Sessions, tracks, chunk uploads, finishing a take, the guest listener |
| [[Walkthrough-Recorder]] | The walkthrough format, code anchors, the headless runner, redaction, freshness |
| [[Sharing-and-Relay]] | Share servers, the tunnel, the relay, sealing, sign-in, SSO |
| [[Desktop-Shell]] | The Tauri shell, the Node sidecar, floating windows, the tray, the titlebar |
| [[Agents-and-MCP]] | MCP tools and transports, the window bridge, the agent dock, connecting each client |
| [[Integrations-and-SDKs]] | The twelve apps, the browser extension, the recorder and embed SDKs, mail |
| [[Android]] | The Android app, how the APK is built, what works and what does not |
| [[Development-Workflow]] | Conventions, the CI checks, branches and pull requests |
| [[Releasing]] | formcompiler, the version sites, the CHANGELOG, the merge-commit flow |
| [[Troubleshooting]] | Known failure modes and their fixes |

## Editing this wiki

The source of truth is `.docs/wiki/` in this repository. Edit pages there on a `docs/*` branch and merge them through a pull request like any other change. The `wiki` workflow (`.github/workflows/wiki.yml`) publishes the folder to the GitHub wiki on every push to main that touches `.docs/wiki/`, and can be run by hand. Direct edits in the GitHub wiki UI are overwritten at the next publish, so keep changes in the repository. The GitHub wiki must have one page created by hand once before the first publish; until then the workflow stops and says so.

`docs/` holds the deeper references these pages link to: `docs/api.md` (the local API), `docs/relay.md`, `docs/integrations.md`, `docs/recorder-sdk.md`, `docs/analytics.md`, `docs/LOOM_PARITY.md` and `docs/beyond-loom.md`. Changing a subsystem's contract means updating its page in the same pull request.

Formatting rules for every page: no emoji anywhere, no em dash (use an interpunct `·`, a comma, a colon or parentheses), versions written `v1.2.3` with dots, times in US Eastern.
