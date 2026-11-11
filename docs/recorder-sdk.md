# Recorder SDK

The recorder SDK lets a website you run record the visitor's screen, camera, or both, in the visitor's browser, with a
record button or controls the site draws itself. The recording is uploaded in chunks to your relay, is shared at once
(a `/v/` link and an `/e/` embed on the relay), and reaches your FormRec library on the next relay sync. Your computer
stays the source of truth: edit, unshare or delete the recording there and the next sync follows.

It is the same idea as Loom's `@loomhq/record-sdk` (setup, `isSupported`, a record button with `onStart`, `onCancel`,
`onComplete`, `onInsertClicked` and `onLifecycleUpdate`, a Standard mode and a Custom UI mode, optional key-pair auth),
hosted by you instead of by a vendor, with no sign-in for guests and no plan limits.

## Two SDKs, and how they relate

| | Hosted recorder SDK (this page) | LAN pairing SDK (`formrec-sdk.js`) |
|---|---|---|
| Script | `<relay>/sdk/formrec-record-sdk.js` | `http://127.0.0.1:8774/formrec-sdk.js` |
| Pages | any site on the internet | pages in a browser on the same computer as FormRec |
| Needs | a relay (`docs/relay.md`) and an app in Settings | FormRec running, the listener turned on |
| Gate | app id, allowed origins, optional signed token | a six-digit code you approve once per origin |
| Lands | on the relay, then in your library on sync | in your library at once |

Both stay. Use the LAN one for a tool on your own machine; use the hosted one for a site your users visit. Both are
configured in Settings, Integrations (the pairing SDK first, then Recorder SDK apps).

## Set up

1. Run a relay and connect this computer to it as the owner (Settings, Relay).
2. Settings, Integrations, Recorder SDK apps: Create app. Give it a name, the origins of the sites that may use it
   (`https://app.example.com`, one per entry, scheme and host and port only; add `http://localhost:3000` for
   development) and a mode:
   - Standard: the hosted recorder (an iframe over your page, or a popup) draws the controls.
   - Custom UI: your page draws the controls and calls the recorder.
3. Copy the page snippet. The app list is sent to the relay when you save, and again on every relay sync.

The app id (`frapp_...`) is public and safe to put in a page. The origin list is what protects it.

## The Standard button

```html
<script src="https://relay.example.com/sdk/formrec-record-sdk.js"></script>
<button id="record">Record</button>
<script>
  const sdk = await FormRec.setup({ appId: 'frapp_...' })
  if (sdk.isSupported()) {
    sdk.configureButton({
      element: document.getElementById('record'),
      hooks: {
        onStart: () => {},
        onCancel: () => {},
        onComplete: (video) => console.log(video.shareUrl, video.embedUrl, video.html),
        onInsertClicked: (video) => insertIntoEditor(video.html),
        onLifecycleUpdate: (state) => {},
      },
    })
  }
</script>
```

`setup({ appId, publicBase?, jwt?, guest? })` opens a session for the page's origin and rejects with an error whose
`code` is `bad-origin` when the page is not registered. `publicBase` is the relay's address and is only needed when the
script is not loaded from the relay. `configureButton({ element, hooks, display?, kind?, title? })` opens the hosted
recorder when the element is clicked: `display: 'modal'` (default) puts it in an iframe over the page, `'popup'` opens a
small window. The recorder offers screen and camera, screen only, camera only, a microphone switch and a tab or system
audio switch, then pause, resume, restart and stop. Setting `onInsertClicked` shows an Insert button on the last screen.

The same events are available as `button.on(name, fn)` and `sdk.on(name, fn)`:

| Event | Hook | When |
|---|---|---|
| `recording-start` | `onStart` | capture has begun |
| `cancel` | `onCancel` | the person closed the recorder before finishing |
| `complete` | `onComplete(video)` | the upload finished |
| `insert-click` | `onInsertClicked(video)` | the person pressed Insert |
| `lifecycle-update` | `onLifecycleUpdate(state)` | every state change |
| `error` | `onError(error)` | the browser or the relay refused |

`lifecycle-update` states, in the order a recording moves through them: `opened`, `permission`, `recording`, `paused`,
`recording` (resumed), `uploading`, `complete`, `closed`. `error` can appear instead of any state after `opened`. A
normal recording with Insert reports: `lifecycle:opened`, `lifecycle:permission`, `start`, `lifecycle:recording`,
`lifecycle:paused`, `lifecycle:recording`, `lifecycle:uploading`, `lifecycle:complete`, `complete`, `insert-click`,
`lifecycle:closed`. Closing without recording reports `lifecycle:opened`, `cancel`, `lifecycle:closed`.

`video` is `{ id, shareId, title, durationMs, shareUrl, embedUrl, html }`: `shareUrl` is `<relay>/v/<shareId>`,
`embedUrl` is `<relay>/e/<shareId>`, and `html` is an iframe snippet for the embed.

The hosted page is served at `<relay>/sdk/record?app=<appId>` with `frame-ancestors` set to the app's origins, so only
those sites can frame it.

## Custom UI

```js
const sdk = await FormRec.setup({ appId: 'frapp_...' })   // an app in Custom UI mode
const recorder = sdk.createRecorder({ kind: 'screen-camera', microphone: true, tabAudio: true, title: 'Bug report' })
recorder.on('tick', (ms) => showTimer(ms))
recorder.on('complete', (video) => save(video.shareUrl))
startButton.onclick = () => recorder.start()    // call from a click: the browser asks for the screen and camera
pauseButton.onclick = () => recorder.pause()
resumeButton.onclick = () => recorder.resume()
restartButton.onclick = () => recorder.restart() // throws away what was recorded, keeps the permissions
stopButton.onclick = async () => { const video = await recorder.stop() }
```

`kind` is `screen-camera` (the camera is drawn as a round bubble over the screen), `screen` or `camera`. Events:
`recording-start`, `pause`, `resume`, `restart`, `cancel`, `complete`, `lifecycle-update`, `error`, `tick`. A Standard
app has no `createRecorder` and a Custom UI app has no `configureButton`; each throws `wrong-mode`, and the relay
enforces the same split.

## Signed tokens (optional key-pair auth)

By default the app id plus the origin check is the gate. For a site that signs its users in, switch the app to Signed
token: the site's server signs a short JWT with a private key and the relay verifies it with the public key you
registered. Add a key in the app's Keys list: paste an RSA (2048 bits or more) or P-256 public key in PEM form, or
Generate a key pair (the private key is shown once and never stored by FormRec).

The token is RS256 or ES256 (the key decides) with these claims:

- `iss`: the app id
- `aud`: the relay's address, for example `https://relay.example.com` (a list that includes it also works)
- `exp`: seconds since 1970, at most 24 hours ahead (one to five minutes is plenty); 60 seconds of clock skew
- `nbf`: optional
- `sub`: optional, your user's id

`none` and HMAC tokens are refused. Pass the token with `FormRec.setup({ appId, jwt })`, as a string or a function that
returns one (it is called again when a session is renewed). A visitor with a valid token is not a guest: guest limits do
not apply. The Settings snippet "Server token" shows a
dependency-free Node example.

## Guest limits

Off by default: FormRec has no plan limits. Set "Guest recordings" (how many recordings one guest may start) and "Guest
length" (seconds) on an app to turn them on. A guest is a visitor without a valid token, identified by the `guest` id the
page passes or one the SDK keeps in `localStorage`. The relay refuses the next recording with `guest-limit`, tells the
recorder the maximum length when a recording starts (it stops itself there), and refuses a longer one at the end with
`too-long`. `sdk.limits` reports the limits and `remaining` to the page.

## What the relay checks

- The `Origin` header is checked on every call against the app's origins, and again when a session is used, so removing
  an origin or the app closes it at once. Calls without an `Origin` header are refused.
- A hosted-page call comes from the relay's own origin and names the embedding page, which must be one of the origins.
- Session tokens are signed by the relay, expire after 12 hours and are bound to the app, the origin and the guest.
- Chunks must arrive in order; a repeated chunk is ignored; the bytes must be a WebM or MP4 of the announced type; one
  recording is at most 2 GiB; unfinished uploads are removed after a day.
- Session and recording starts are rate limited per client address.

Cross-origin requests carry the session token in an `Authorization` header, not in cookies, so third-party cookie
settings do not matter.

## How it reaches your library

A finished recording is stored on the relay as a shared recording (link share, view counts on), listed in the changes
journal as `sdk-recording`. The next relay sync (the relay feature's schedule, or "Sync now" in Settings, Relay) downloads the
picture, saves the recording under the same id with the same share id, and publishes it like any other shared recording.
After that it is yours: unshare it or move it to the Trash and the next sync takes the relay copy down.

## For agents

`formrec_integrations` reports `recorderSdk`: the relay address, the script address and every app (id, name, mode,
authentication, origins, key ids and algorithms, limits). Private keys are never kept, and public keys are not listed.

## Types

`<relay>/sdk/formrec-record-sdk.d.ts` (also `dist/web/formrec-record-sdk.d.ts`) types `window.FormRec` and every
option, hook and event. Save it next to your code and `import type { FormRecVideo } from './formrec-record-sdk'`.

## Browser support

Tested in Chromium. Other desktop browsers work when they provide the same APIs (Safari records MP4, which the relay
accepts). `sdk.isSupported()` is true when the page is a secure context
(`https:` or `localhost`) and the browser has `MediaRecorder` and screen capture. Tab audio depends on the browser and the
surface the person picks. Phones cannot share their screen from a web page; use the phone recorder instead.

## API

The relay's routes are listed at the top of `src/relay/recsdk/server.ts`; the app list is edited with
`/api/integrations/recsdk` on your computer (`src/features/integrations/recsdk.ts`) and pushed to the relay with
`PUT /relay-api/sdk/apps`.
