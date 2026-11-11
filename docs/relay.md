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
| `FORMREC_RELAY_SEAL_KEY` | Optional, 32 bytes base64 (`openssl rand -base64 32`). Seals every file the relay keeps at rest, see "Sealing at rest" below. |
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
backoff when the relay is unreachable, up to 10 minutes) and has a "Sync now" button. The cursor it sends is also its
acknowledgement of everything before it (see "The journal" below). It merges them by id, so a repeat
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
  list and what viewers did. Sealing narrows that: with `FORMREC_RELAY_SEAL_KEY` every file the relay keeps is encrypted at
  rest with AES-256-GCM (see "Sealing at rest"), so a copy of the data folder or the bucket alone shows nothing: no video,
  no title, no email address, no comment. The key must be available to the running relay, so someone who controls the
  running relay can still read it. Keep a copy of the seal key; sealed files cannot be recovered without it.
- **Transport.** Run the relay behind https (Cloud Run does; Caddy does on a VPS). FormRec refuses a plain http relay address
  except for localhost.
- **Journal.** Compacted instead of filling up, see "The journal" below. Do not delete `relay/changes.jsonl` or
  `relay/changes-state.json` by hand.

## SSO and SCIM for teams (Settings, SSO and provisioning)

Optional, owner-only, and only on a relay. Everything is configured from the owner's computer (signed `/relay-api/sso/...`).

- **Domains.** The owner claims a domain. The relay issues a random token and proves the domain by a DNS TXT record
  (`_formrec-challenge.<domain>` = `formrec-domain-verification=<token>`, read with `node:dns/promises`) or by a one-time
  link emailed to `admin@`, `administrator@`, `hostmaster@`, `postmaster@` or `webmaster@` the domain (24 hours, needs the
  relay's mail). Public mail providers (gmail.com and the like) cannot be claimed. The list shows the method and the date.
- **SSO is OpenID Connect or SAML 2.0.** A verified domain gets one connection of either kind. OpenID Connect
  (`src/features/share/oidc.ts`: discovery, PKCE, state, nonce, RS256 and ES256 ID tokens) works with Okta, Microsoft
  Entra, Google Workspace and any issuer with discovery. SAML 2.0 (`src/features/sso/saml.ts`, over @node-saml/node-saml
  5.2.0 and its xml-crypto) is Web Browser SSO, service-provider initiated (or started at the identity provider, below): the
  AuthnRequest goes by HTTP-Redirect and the response comes back by HTTP-POST. Routes on any share server:
  `/s-api/auth/saml/sso-<hash>/metadata` (the service provider's metadata, to hand to the identity provider), `/login`,
  `/acs` and `/slo` (single logout, below). The owner gives the identity provider's
  metadata (address or pasted XML) or types the entity id, sign-in address (https) and certificates (up to 6, so a
  certificate can be rotated). Checks, all refused with a clear message and no session: the assertion must be signed
  (a response signed only on the outside is refused, so in Microsoft Entra set the signing option to sign the SAML
  assertion), by one of the listed certificates with SHA-256; Audience equals the service provider entity id; Destination
  and Recipient equal the ACS address; InResponseTo is a request this relay made in the last 5 minutes and is used once;
  an assertion id is used once; the time window is checked with 60 seconds of skew; a NameID or attribute with an XML
  comment inside is refused; the email must be in the verified domain; DOCTYPE and entities are refused. Requests and
  assertion ids are kept in `<data>/sso/saml-state.json`. When that file is there but cannot be read, every SAML step
  (starting a sign-in, the response, single logout) answers 503 with a page that says single sign-on is paused, makes no
  session and leaves the file as it is; the relay's log names it, and sign-in works again once the owner repairs or
  removes it. After the identity is known SAML and OpenID Connect share one path (session, Domain Capture, role, Enforce
  SSO), so they cannot drift.
- **SAML sign-in started at the identity provider.** Identity providers are mostly used from an app tile (Okta, Entra),
  which posts a response nobody asked for. Off by default, per connection; the owner turns it on in Settings, SSO and
  provisioning, "Sign-in from the provider". When off, such a response is refused as before. When on, the ACS accepts a
  response that has no InResponseTo (neither on the Response nor in the signed assertion's bearer confirmation) only if
  everything else holds exactly as for sign-in started here: assertion signed by one of the connection's certificates,
  audience, Destination, Recipient, NotOnOrAfter, an assertion id not seen before (the same replay cache, kept until the
  assertion expires), a clean NameID, the email at the verified domain. It must also be at most five minutes old by its
  IssueInstant (with the minute of skew), whatever NotOnOrAfter the provider gave, since no request of ours bounds it. A response that carries an InResponseTo still goes
  the other way, against the requests this relay made, with the cookie. A signed answer to one of our requests cannot be
  passed off as unsolicited by stripping the attribute from the Response around it: the assertion's own InResponseTo is
  signed and refused. RelayState, when present, is taken only as a path on this server (a share page or the same few paths
  a sign-in may return to; no scheme, host, `//` or backslash); anything else is ignored and the person lands on the front
  page. What it gives up: the login-CSRF guard of sign-in started here (a cookie that must equal the RelayState) cannot
  apply, because no browser began the sign-in, which is why it is off by default and Settings says so in one line.
- **SAML single logout** (`src/features/sso/saml-logout.ts`, `/s-api/auth/saml/sso-<hash>/slo`, both bindings). The SP
  metadata lists the endpoint over HTTP-Redirect and HTTP-POST and a signing certificate: the relay makes an RSA 2048 key
  pair for the connection the first time it is saved, keeps it in `<data>/sso/saml-keys.json` (0600, a sealed record on a
  sealed relay, removed with the connection) and signs its logout messages with it (SHA-256). Signing out of a share
  server with a session that came from SAML ends the local session first, in any case; when the identity provider's
  metadata has a SingleLogoutService for the Redirect binding, the answer also carries the signed LogoutRequest address (the
  NameID and SessionIndex kept from the sign-in are in it) and the page goes there. A LogoutRequest from the provider must
  be signed by one of the connection's certificates (a query signature over HTTP-Redirect, an enveloped signature over
  HTTP-POST), come from the pinned issuer, be addressed to this endpoint, be at most 5 minutes old, carry a request id
  not seen before, a plain-text NameID and at least one SessionIndex; it ends the SAML sessions of this connection with
  that NameID and one of those SessionIndex values and nothing else (email-link sessions, other people, other
  connections stay), and is answered with a signed LogoutResponse sent back to the provider's address (Success; Requester
  with UnknownPrincipal when it knew no such session). Unsigned, wrong-key, changed, misaddressed, stale, replayed,
  unknown-session and malformed messages change nothing. node-saml 5.2.0 supplies the signature checks and the message
  building; it accepts an unsigned Redirect-binding message with a debug line only, does not compare Destination, ignores
  IssueInstant and remembers no request id, so those checks are this relay's. A LogoutResponse to our request is taken
  once and only when signed. A provider with no SingleLogoutService is signed out of locally only; its own requests are
  still honoured, with no address to answer to.
- **Domain Capture.** A person who signs in through the domain's SSO joins the workspace on the spot (just-in-time) with the
  role from the ID token claim the owner names (`default`, `creator`, `viewer`, `admin`; `default` is a viewer, like Loom's
  `loomMemberRole`) or the domain's default role. A person the workspace deactivated stays out. With Domain Capture off, only
  people the workspace already knows get in.
- **Enforce SSO.** The relay then refuses an email link (and any other provider) for addresses at the domain, ends that
  domain's other sessions, and answers with the SSO start address. It can be switched on only after one successful SSO sign-in,
  so a wrong client id cannot lock a team out.
- **SCIM 2.0** (RFC 7643, RFC 7644) at `<relay>/scim/v2`: ServiceProviderConfig, ResourceTypes, Schemas, Users and Groups
  with filters (`eq ne co sw ew gt ge lt le pr`, `and or not`), paging (at most 200 a page), PATCH (add, replace, remove,
  including `active` and group members) and DELETE. A bearer token the owner creates or rotates (shown once; the relay keeps
  a SHA-256 hash). `userName` is the person's email and must be on a verified domain. A person's role is the extension
  attribute `urn:formrec:params:scim:schemas:extension:workspace:2.0:User` `role`, else the highest role the owner mapped to one of
  their groups, else the SCIM default role. `active:false` or DELETE deactivates the person on the relay at once: their
  sessions and enrolled relay keys end before the answer is sent. Not supported: bulk, sort, ETag, password change.
- **The computer stays the source of truth.** People made on the relay (SSO or SCIM) reach the owner's computer through the
  sync's pull (`GET /relay-api/workspace?scimSince=N`); the computer applies them and acknowledges the revision (`scimAck`)
  in its next push. Until then the relay keeps the identity provider's version of those people over the pushed one
  (`mergePushed`), so the owner's push can never undo a deprovision. For people the identity provider provisions, it is the
  authority for role, active and groups.

## What the relay stores, and what it does not claim (R4-42, R4-46 to R4-51)

- **Stored on the relay, in its data folder** (0600 files in 0700 folders): published recordings and their records, the
  people list and policy the owner pushed, engage data, sign-in sessions (only the hash of each cookie id), email links
  (hashed), the SSO settings (`sso/config.json`: domains, connections, the SCIM token as a hash), the SCIM users and groups
  (`sso/scim.json`), the activity log, and the OpenID client secrets and mail settings the owner pushed (plain in their 0600
  files, like the viewer sign-in providers).
- **Encryption at rest.** With `FORMREC_RELAY_SEAL_KEY` every file the relay writes is AES-256-GCM sealed: media, records,
  people, SSO settings, client secrets, the SCIM data and the journal alike (next section). Without the key nothing is
  sealed and the files are as described above; the host's disk encryption is then the protection.
- **Region and residency (R4-46).** The data lives where the operator runs the relay; FormRec has no regions of its own.
- **No certification (R4-47, R4-48, R4-49).** FormRec claims no SOC 2, ISO 27001, GDPR or HIPAA compliance or attestation.
  The relay is software you run; any such claim belongs to you and your host.
- **Availability (R4-51).** No uptime promise. The operator's host decides the uptime.
- **Isolation (R4-50).** Files 0600 in 0700 folders, https required for the relay address, signed owner requests, hashed
  tokens and cookies, and with a seal key every file sealed (next section).

## Sealing at rest (R4-50)

Set `FORMREC_RELAY_SEAL_KEY` and the relay seals what it keeps, through one seam (`src/store/sealed.ts`) that every store
reads and writes through: `src/features/store.ts` (feature JSON and sidecars), the library's `atomicWrite`, the relay's own
stores (keys and enrollment, OAuth clients and grants, the bridge switch, the recorder SDK apps and secret, the journal), the
share stores (settings, sign-in sessions and email links, view events), engage, SSO and SCIM, team spaces, app config, mail
settings and the activity log. A test walks the whole data folder after a realistic session and fails on any file that
does not start with a seal magic or that holds a known string (the recording title, an email address, a comment, a client
secret, the SMTP password, the SCIM token) in the clear.

- **Two formats, one key derivation.** Media (video, pictures, audio) is sealed in 64 KiB chunks so a `Range` read decrypts
  only the chunks it needs (magic `FRSEAL01`, `src/relay/seal.ts`). Everything else, and an upload in flight, uses a small-file
  format with its own magic `FRSEALJ1`: a 32-byte header (magic, a random 16-byte salt) and records, each a length, a random
  nonce, the ciphertext and a 16-byte tag. The file key is `HKDF-SHA256(sealKey, salt, "formrec-relay-seal-v1")`, one per
  file, and the header is authenticated. A whole file is one record; a log (the journal, view events, the activity log) gains
  one record per append and is never read to append. A media file and a small file can never be mistaken for each other.
- **An upload in flight is sealed too.** Each chunk of a staged file becomes one record, so the staging folder never holds
  video or JSON in the clear. A chunk is held in memory for the moment it takes to hash and seal it; a sealed relay therefore
  takes at most 64 MiB in one request (installs send 16 MiB).
- **Files from before the key** are read as they are and sealed in place when the relay starts, atomically (one rename each).
  A relay started with no key leaves plain files plain and changes nothing on disk. A relay started with a key that does not
  open the folder refuses to start ("does not open the sealed files"); started without the key on a sealed folder it
  reports that the files are sealed.
- **What is not sealed.** File names and sizes, the folder layout, and file times. The key itself is never on disk. Keep a copy:
  without it the sealed files cannot be recovered. A plain upload staged by an earlier run without a key is sealed when its next
  chunk arrives, or when it is published.
- **A viewer's uploads** (a recorded reply, an answer to a video request) are validated as WebM and then sealed in place before
  they are kept.

## The journal

The journal (`relay/changes.jsonl`) lists what viewers did in order, each entry with a sequence number. It used to fail at
64 MiB ("the changes journal is full"); it is now compacted.

- **Acknowledgement.** An install asking `GET /relay-api/changes?since=cN` says it has applied everything up to `N`
  (FormRec moves its cursor only past changes it applied). The relay keeps each enrolled install's highest `N` in
  `relay/changes-state.json`. An install acknowledges on the pass after the one that applied the changes.
- **Compaction.** When the file passes 64 MiB at an append, entries every enrolled install has acknowledged are dropped. A
  revoked key is not enrolled and holds nothing; an install that never asked holds everything from the start. If the slowest
  install still holds more than half the cap, the oldest entries go anyway, so the file is always bounded; that install is
  then told to do the full pull (below). Sequence numbers are never reused: the highest dropped number is kept in the state
  file, and the next number is always above it, also after a restart.
- **The full pull.** An install whose cursor is older than the oldest kept entry (or that has none, after entries were
  dropped) gets `resync: true` and the relay's own records as changes, a recording at a time, instead of the journal: every
  comment, reaction and follow (`engage.json`), every deletion (the tombstones), every view event and who identified, every
  answered video request and every recorder SDK recording. The cursor of a page is `r<head>.<next>`; the last page hands
  over `c<head>`, the journal's head when the pull began, so what happened meanwhile is read from the journal. FormRec applies
  changes by id, so what it already has changes nothing and nothing is lost. A key that is not the owner's gets the
  recordings it published. Call-to-action clicks come back from the relay's activity log (the newest 50 per recording, as
  `cta-click` changes with their own cursor `x<hash>` and `clickedAt`); FormRec skips the ones it already heard of (older
  than five minutes before its last sync began, or already notified between the click and ten minutes after that).
- **Sealing.** The journal and its state file are sealed like everything else, and stay sealed through compaction.

## The owner's bridge: what it offers a remote agent

With the bridge on (Settings, Agents, "Reach this computer"), the owner's signed-in agent reaches this computer through an
outbound long poll, and this computer answers with the same MCP server the app's own endpoints use. The owner chooses what
that server offers, in the same Settings group as the switch and the owner's address:

- **Everything** (the default). Every core and feature tool, as before. Nothing changes until the owner picks another choice.
- **No destructive tools.** Leaves out every tool that may remove or overwrite something, and every tool that does not say.
- **Read only.** Offers only tools whose annotations say `readOnlyHint: true`.
- **Never offer these tools.** A list of tool names, left out under any choice. A name that is no tool (a typo) is shown
  under the field ("Not a tool name: ..."), because a mistyped name would otherwise offer the tool it meant to hide.

The choice is read from each tool's annotations, the way the MCP specification defines them: a tool is read only when
`readOnlyHint` is true, and destructive unless `readOnlyHint` is true or `destructiveHint` is false. **A tool with no
annotations counts as destructive** (and is not read only), so a tool added without annotations is never offered under
"No destructive tools" or "Read only". The rule is `refusalFor` in `src/mcp/scope.ts`; `buildServer` (`src/mcp/server.ts`)
takes it as `scope` and `deny` in `ToolSet` and disables the tools it refuses, so they are not listed.

It is enforced on this computer, where the bridge lists and calls tools (`src/features/relay/bridge.ts`), not at the
relay. The settings (`<data>/relay/remote.json`, with `scope` and `deny`) are read on every call, so a change reaches an
agent that is already connected at its next request: the session is rebuilt under the new choice, with the same session id. A
call to a tool that is not offered answers with a tool error (`isError`) that says why, for example "formrec_delete is not
offered through the bridge: the owner chose no destructive tools and formrec_delete may remove or overwrite something", and
runs nothing. The relay's own `/mcp` tools are unaffected: they never include a local tool.

**The bridge never returns the owner's token.** The app's own player links carry the run's token in their address
(`/?token=...`). Through 0.8.0 the bridge's tools (`formrec_get`, `formrec_open` and the others that return a player link)
gave a remote agent that link, and with the token an agent could call the app's own routes, Settings included, whatever
the choice above. The bridge now builds its tools with no player base (`bridgeFor` in `src/features/relay/index.ts`), so no
answer carries a link or the token, under every choice. A rule for new tools: a tool offered through the bridge must not
return the owner's token. `tests/bridgescope-audit.test.ts` ("no tool answer carries the owner token, so a remote agent
cannot drive the app with it") checks it.

`PUT /api/relay/remote/bridge` takes `{ bridge, ownerEmail?, scope?, deny? }`; a field left out keeps its stored value.
`GET /api/relay/remote` returns `settings.scope`, `settings.deny` and `unknownDeny`. The controls are static in the page
(the deny note has a fixed height), so filling them moves nothing; `tests/bridgescope-e2e.test.ts` measures layout shift at
4x CPU throttling from first paint and requires 0.

## Seams left for later

Team library sync is not part of this release. The places it plugs in are
`addRelayRoute` in `src/relay/api.ts` (add a route behind the same signed-request check) and the `/apps/<id>/...` mount, which
hands an integration app an `AppContext` (`src/apps/context.ts`), the same one FormRec's own tunnel uses.

## Known limits

- Tasks viewers change are not synced back, only the ones you set.
- A sync run by the MCP process does not fire the webhooks of the main app process; they fire when the app's own loop next pulls.
- A protected share looked up by link returns no preview to an integration app.
- Uploads go in 16 MiB chunks, each hash-checked, because Cloud Run limits a request to 32 MiB.
