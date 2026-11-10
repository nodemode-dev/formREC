# Parity: extension (the FormRec browser extension)

FormRec 0.4.0 ships a Manifest V3 browser extension in `extension/` (Chrome and Edge; loads in Firefox 128+ for the
popup, pairing, the recorder window, compose buttons and inline play, while tab capture, which needs `chrome.tabCapture`
and offscreen documents, is Chromium only and its button is disabled where missing). It talks only to FormRec on
127.0.0.1, with a token of its own issued at pairing.

| Row | Loom feature | What FormRec does | Where | Verified |
| --- | --- | --- | --- | --- |
| R1-01 | Recording platforms (Chrome extension, desktop, mobile, SDK) | FormRec already records in its web client, desktop app and over MCP; 0.4.0 adds the browser extension as a recording platform for Chrome and Edge (Firefox-compatible manifest: `background.scripts`, gecko id). Unlike Loom, Linux and ChromeOS work, since the extension only needs Chromium. Pairing: Settings makes a one-time code `<port>-ABCD-EFGH` (ten minutes, five wrong guesses drop it); the popup spends it at `POST /api/extension/pair` and keeps a `fre_` token (only its SHA-256 is stored, `<data>/extension/browsers.json`, 0600); Settings lists paired browsers and revokes them. | `extension/manifest.json`, `extension/popup.*`, `extension/lib/client.js`, `src/features/extension/{browsers,gate,scope,index}.ts`, routes `/api/extension/{code,browsers,pair,x/*}`, `web/src/features/extension.ts` (`[data-extension-settings]`), `scripts/extension-pack.mjs` | `tests/extension-pair.test.ts` (pairing, revoke, scope), `tests/extension-manifest.test.ts` (manifest valid, permissions justified, pack), `tests/extension-e2e.test.ts` "loads as a Manifest V3 extension", "pairs from the popup"; screenshots `extension-popup-pair.png`, `extension-settings.png` |
| R1-08 | Record the current browser tab (with its audio) | The popup's Tab mode and Quick Record capture the active tab with `chrome.tabCapture.getMediaStreamId` and record it in an offscreen document (tab picture and tab audio as the screen track, the microphone as its own track), keeping the tab audible; chunks go to the studio upload API through the extension routes as they record. Screen, Camera and Audio modes use the recorder window (`getDisplayMedia` picks a screen, a window or a tab). | `extension/background.js` `startTab`, `extension/offscreen.js`, `extension/lib/record.js` (`Take`), `extension/recorder.*` | `tests/extension-e2e.test.ts` "records a take into FormRec with the extension token" (lib/record.js from an extension page: screen and mic tracks with bytes, saved and listed). Real tab capture needs a person invoking the extension, which headless Chromium cannot do; not exercised end to end. |
| R1-14 | Camera bubble (extension bubble tied to its tab) | With Camera bubble on, a closed-shadow-root bubble is injected into the recorded tab (`content/bubble.js`), framing an extension page that shows the camera, so the bubble is part of the tab's picture, like Loom's. Draggable, `position: fixed`, takes no space in the page. Layout (shape, size, corner, mirror, border) comes from `GET /api/extension/x/bubble`: the effects feature's `<data>/effects/bubble.json` when present, else a 200 px circle at the bottom left. Screen mode records the camera as its own track (FormRec's player shows it as a bubble). | `extension/content/bubble.js`, `extension/bubble.*`, `src/features/extension/gate.ts` `BubbleSchema` | `tests/extension-pair.test.ts` "serves the camera bubble layout"; injection itself runs only after a tab capture (see R1-08), not exercised headless |
| R1-54 | Quick Record | Toolbar popup: one Quick Record button with the last chosen mode and toggles; keyboard command `quick-record` (Alt+Shift+R) starts or stops a tab recording of the active tab; `_execute_action` (Alt+Shift+F) opens the popup. In supported web apps, the compose box record button (R4-61) starts a recording from where you write. | `extension/manifest.json` `commands`, `extension/background.js` `quickRecord`, `extension/popup.js` | `tests/extension-manifest.test.ts` (command and key), e2e popup screenshot `extension-popup-record.png` |
| R4-61 | Record button injected into web apps | On Gmail, GitHub, GitLab, Jira (atlassian.net), Linear, HubSpot and Zendesk, a FormRec button sits on the corner of each compose box (a fixed overlay, so the page never moves). It opens the recorder window; when the take is saved, the service worker makes its link and inserts it into that compose box (Markdown on GitHub, GitLab and Linear; `title: url` elsewhere). Chrome only lets a tab be captured after the person invokes the extension on it, so this path records through the screen picker (this tab is one of the choices). | `extension/content/sites.js`, `extension/lib/links.js` `siteOf`, `composeSelectors`, `insertionFor`, `[data-formrec-record]` | `tests/extension-manifest.test.ts` "knows the sites and what to insert"; `tests/extension-e2e.test.ts` "adds a record button to a GitHub compose box, inserts the link" (clicks the button, the recorder window opens for that tab, the saved link lands in the textarea); screenshot `extension-github.png` |
| R4-62 | Link expanding and inline play | FormRec links in what you read on those sites get an inline player card after the link (a fixed 16:9 frame, never inside an editable area). A local player link `http://127.0.0.1:<port>/#/f/<id>` plays through the extension's scoped media route; a share link on an origin FormRec has handed the extension (learned when the share feature makes one) shows its share page. | `extension/content/sites.js` `scanLinks`, `extension/player.*`, `extension/lib/links.js` `formrecLink`, `findFormrecLinks`, `[data-formrec-card]` | `tests/extension-manifest.test.ts` "knows a FormRec link", "finds links in text"; `tests/extension-e2e.test.ts` (card appears, title and video load); screenshot `extension-github.png` |
| R3-22 | Unfurl and inline play in third-party apps | Same as R4-62: the extension is FormRec's unfurler. Per-app toggles are the manifest's site list; FormRec has no cloud unfurl service (Embedly, iFramely), so pages without the extension show the plain link or the share feature's own page. | as R4-62 | as R4-62 |

## The extension token's scope

`scope.ts` maps every `/api/extension/x/<rest>` request to the one main route it stands for, or refuses it:
start a session, then drive, upload to and save only sessions this browser started; list recordings, read one and its
media (`video.webm`, `track-*.webm` only); make a share link; read the bubble layout. The gate forwards allowed requests
to 127.0.0.1 with the main token, which never leaves the server. An extension token on any other route is a 401 (the
main token check), and a refused x route is a 403. Requests carrying a web page's Origin are refused outright.

## What the integrator wires

- The `hook:` commit adds `gates?: ApiRoutes[]` to `ServerOptions` (tried before the token check) and passes
  `extensionGate(ctx)` in `src/app.ts`. The gate answers only `/api/extension/pair` and `/api/extension/x/*`.
- Share links: the gate calls `POST /api/share/<recordingId>/links` (`SHARE_PATH` in `gate.ts`) and takes the first
  http(s) `url`, `link.url` or `links[0].url` from the reply. If the share feature's route differs, change `SHARE_PATH`;
  without it the extension uses the local player link.
- Bubble layout: `<data>/effects/bubble.json` with `shape`, `size`, `corner`, `mirror`, `border` (any missing field falls
  back to the default). If effects keeps it elsewhere, change the read in `gate.ts`.
- NOTICE.md: the extension icons in `extension/icons/` are the FormRec app icon (formrec_icon_dark.png) resized.

## Not done

- Tab capture, the offscreen document and the bubble injection are not exercised end to end in a test: Chromium allows
  `tabCapture` only after a person clicks the toolbar button or presses the command, which Playwright cannot do.
- Firefox: tab capture is not available (the Tab button is disabled); the rest is untested there.
- No store listing or signing; `node scripts/extension-pack.mjs` writes `dist/formrec-extension-<version>.zip`.
