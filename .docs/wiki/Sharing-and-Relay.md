# Sharing and Relay

Sharing serves a recording's share page to viewers. On this network, the app's own share listener answers. For the internet, two public servers answer the share routes only: the tunnel's share-only origin on this computer, and the relay, a FormREC you deploy elsewhere that holds only what a share page reads. `docs/relay.md` is the full design.

## Layout

| Path | What lives there |
| --- | --- |
| `src/features/share/` | share links, privacy, the share page, `handleShareRequest` with hardened limits |
| `web/share.html`, `web/src/share-view.ts` | the share page and its player |
| `src/features/tunnel/` | the tunnel: a share-only server on 127.0.0.1:8776 behind a Cloudflare quick tunnel, a named tunnel, Tailscale Funnel or ngrok |
| `src/features/relay/` | the app's side of the relay: enrolling, publishing, pulling back views and comments |
| `src/relay/server.ts` | `PublicShareServer` over a relay data folder |
| `src/relay/api.ts`, `src/relay/sign.ts`, `src/relay/auth.ts` | `/relay-api/*` for enrolled installs: signed requests |
| `src/relay/allow.ts` | what may be pushed |
| `src/relay/store.ts`, `src/relay/seal.ts` | the relay's store; AES-256-GCM at rest |
| `src/relay/changes.ts`, `src/relay/merge.ts` | the journal synced home; merging |
| `src/relay/oauth.ts`, `src/relay/oauth-store.ts`, `src/relay/remote.ts`, `src/relay/mcp-tools.ts`, `src/relay/bridge.ts` | OAuth 2.1 for remote agents, their tools, and the bridge to this computer |
| `src/relay/sso-api.ts`, `src/relay/scim/`, `src/features/sso/` | SAML 2.0 and OpenID Connect sign-in; SCIM 2.0 provisioning |
| `src/relay/team.ts`, `src/features/teamsync/` | team spaces shared through one relay |
| `src/relay/recsdk/` | the hosted recorder SDK |
| `src/relay/cli.ts` | `formrec relay` and `formrec relay enroll` |
| `relay/Dockerfile`, `relay/cloudrun.md`, `relay/vps.md` | deploying a relay |
| `src/store/sealed.ts` | the one seam for every read and write of a relay's data folder |

## How it works

The relay is the same program run as `formrec relay` on a server (port 8780, or `$PORT`). An install enrolls with the code the relay printed, then publishes a recording by pushing only what its share page reads, signed with the install's own key. The computer stays the source of truth; views, comments and replies come back through the change journal. With `FORMREC_RELAY_SEAL_KEY` set, small files are sealed records and media keep the relay's sealed format.

The tunnel needs no server: the app starts a share-only origin on loopback and a tunnel program in front of it. Links work while the computer is on.

Remote agents reach the relay's `/mcp` with OAuth 2.1 and see only what the person who approved them may open. With the bridge on, `/mcp/bridge` passes calls to this computer while it is online, limited by what the owner chose to offer (Everything, No destructive tools, Read only, and tools never offered).

## The contract

1. Public share servers answer the share routes only, through `handleShareRequest` with hardened limits, plus the routes they add in `before`. Never the library or the API.
2. They trust a forwarded address only where they can (the tunnel listens on loopback; the relay with `FORMREC_RELAY_TRUST_PROXY`).
3. Every read and write of a relay's data folder goes through `src/store/sealed.ts`; `tests/relay-vault-seam.test.ts` refuses a relay module that goes around it.
4. The bridge never returns the owner's token: its tools are built with no player base, and a tool offered through it must not return one (`tests/bridgescope-audit.test.ts`).
5. Only what `allow.ts` permits may be pushed.

## Gotchas

- The live link for viewers of a take in progress works on this network and the tunnel, not through the relay.
- Viewer sign-in (magic links, an identity provider) and SCIM live on the relay.
- `FORMREC_RELAY_URL`, `FORMREC_RELAY_DATA`, `PORT`, `FORMREC_RELAY_SEAL_KEY` and `FORMREC_RELAY_TRUST_PROXY` configure it; see `docs/relay.md`.

## Related

[[Architecture]] · [[Manual-Sharing-and-Teams]] · [[Agents-and-MCP]]
