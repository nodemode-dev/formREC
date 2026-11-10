# The relay

A FormRec share link normally works while your computer is on and reachable. A relay is a small server you run (Cloud Run, a
VPS, Docker) that makes share links work for anyone on the internet, all the time. Your computer stays the source of truth:
it pushes what a share page needs, and the relay hands back what viewers did.

```
formrec relay [--port N] [--data DIR] [--public-url URL]
formrec relay enroll [--data DIR]        a new single-use enrollment code
```

Set up: [Cloud Run](../relay/cloudrun.md), [a VPS with systemd and Caddy](../relay/vps.md), or the
[Dockerfile](../relay/Dockerfile). Then in FormRec open Settings, Relay, paste the relay's address and its enrollment code,
and press Connect. Share a recording and choose "Publish to the relay" in the share dialog; the public link shows first.

## Settings the relay reads

| Variable | Meaning |
| --- | --- |
| `FORMREC_RELAY_URL` | The public https address, used in links and Open Graph tags. `--public-url` overrides it. |
| `FORMREC_RELAY_DATA` | The data folder. Default `~/formrec-relay`. `--data` overrides it. It uses FormRec's data-folder layout. |
| `PORT` | The port. Default 8780. `--port` overrides it. The relay listens on 0.0.0.0. |
| `FORMREC_RELAY_SEAL_KEY` | Optional, 32 bytes base64 (`openssl rand -base64 32`). Seals media at rest, see below. |
| `FORMREC_RELAY_TRUST_PROXY` | `1` when a proxy you run is the only way in: the last `X-Forwarded-For` hop becomes the viewer's address for rate limits. Leave it unset otherwise, or a viewer could pick their own address. |

## What is pushed

Only what a share page reads, by name, with a size cap on each (`src/relay/allow.ts`). The relay refuses any other file name.

- The recording record (`recording.json`: title, summary, chapters, steps) and the share record (`share.json`: privacy,
  the people and domains allowed, and for a password share the password's scrypt hash and salt, never the password).
- The video (`video.webm`, or the recording's tracks and MP4), the poster, the preview GIF, the picture, and the MP4 and
  renditions FormRec made for sharing. The download MP4 goes only when the share allows downloads and the policy does too.
- Captions, chapters and the transcript, unless you hid the transcript from viewers.
- Calls to action, switches and tasks (`engage.json` without any comments).
- The workspace: the sharing policy, branding with the logo, and the people list. The relay needs these to apply the same gates
  to a viewer that your computer would. The people list includes names and emails.
- The video requests you sent and an integration app's fields, when you use them.

A republish names the whole set; files the relay already has with the same hash are skipped. A recording stops being
published when you stop its share or move it to the Trash.

## What never leaves the computer

Any file the allowlist does not name (the original capture and the editing project among them), every recording you did not publish,
the Trash, your AI key and other settings, API tokens, and the signing private key (`<data>/relay/key.json`, mode 0600). Comments and replies are not pushed with the recording: only the ones you write yourself go up, one at a time, merged by id.

## What comes back

Views, comments, reactions, replies, follows, call-to-action clicks, identify emails and video request answers are kept by the
relay in its own files and listed in order at `GET /relay-api/changes?since=<cursor>`. FormRec asks every 30 seconds (with
backoff when the relay is unreachable, up to 10 minutes) and has a "Sync now" button. It merges them by id, so a repeat
changes nothing: the latest `updatedAt` wins for an edit, a deletion beats an edit, and a follow newer than its deletion
stays. Insights, notifications and webhooks then fire on your computer as if the viewer had been local.

## Trust model

- **Enrollment.** The first start prints a single-use code that expires in 24 hours. `formrec relay enroll` makes another.
  Enrolling sends a public key; the private key stays on your computer. The first key enrolled is the owner. The owner
  lists and revokes keys (`GET`, `DELETE /relay-api/keys`); the owner key cannot be revoked.
- **Signed requests.** Every request that is not a viewer's carries `X-FormRec-Key`, `X-FormRec-Date` (within 5 minutes)
  and `X-FormRec-Signature`, an Ed25519 signature over `method`, path with query, date and the SHA-256 of the body. A request
  seen once is refused if replayed (the replay cache is in memory, so a restart forgets it; the 5-minute window bounds that).
  Nothing travels as a bearer token, so a log of requests cannot be replayed into new requests.
- **Keys other than the owner.** A non-owner key can publish recordings and sync them. It sees only its own recordings and the
  changes about them. It cannot change the workspace.
- **Viewers.** Gates (a password, specific people, one-time codes, the expiry, the download policy) run on the relay the same
  way as on your computer. The relay keeps the one-time codes and shows them to the owner through the app.
- **The relay operator can read what is published.** Anyone with the relay's files can read shared recordings, the people
  list and what viewers did. Sealing narrows that: with `FORMREC_RELAY_SEAL_KEY` media is encrypted at rest with
  AES-256-GCM in 64 KiB chunks, so a copy of the data folder or the bucket alone shows no video. The key must be available
  to the running relay, so someone who controls the running relay can still read it. Captions, the transcript and the
  records are not sealed. Keep a copy of the seal key; sealed media cannot be recovered without it.
- **Transport.** Run the relay behind https (Cloud Run does; Caddy does on a VPS). FormRec refuses a plain http relay address
  except for localhost.
- **Journal.** The relay's change journal is capped at 64 MiB. Past that the relay stops journalling new changes and reports
  "the changes journal is full". Nothing trims it yet; do not delete the file by hand, because FormRec's cursor would then
  point past the end.

## Seams left for later

Viewer sign-in, SSO, SCIM and team library sync are not part of this release. The places they plug in are
`addRelayRoute` in `src/relay/api.ts` (add a route behind the same signed-request check) and the `/apps/<id>/...` mount, which
hands an integration app an `AppContext` (`src/apps/context.ts`), the same one FormRec's own tunnel uses.

## Known limits

- Tasks viewers change are not synced back, only the ones you set.
- A sync run by the MCP process does not fire the webhooks of the main app process; they fire when the app's own loop next pulls.
- A protected share looked up by link returns no preview to an integration app.
- Uploads go in 16 MiB chunks, each hash-checked, because Cloud Run limits a request to 32 MiB.
