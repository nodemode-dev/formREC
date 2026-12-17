# Server

The server is FormREC's engine: a Node 22 HTTP server in `src/` that listens on 127.0.0.1 only, serves the window and its API, keeps the library, and runs every feature. The command line, the desktop app and the MCP process all start it through the same code. `docs/api.md` documents the local API in full.

## Layout

| Path | What lives there |
| --- | --- |
| `src/cli.ts`, `src/args.ts` | the command line and its arguments |
| `src/serve.ts` | `startServe`: owns the port, switches workspaces live (`host.switchTo`) |
| `src/app.ts` | assembles the loopback server, the studio routes and the guest listener |
| `src/server/http.ts` | the route list (in its header comment), the client files, demos, brand files, uploads, the agent and person route sets |
| `src/server/token.ts` | the run's token |
| `src/server/window-key.ts` | the page key and the window key for changes only the person may make |
| `src/server/player-link.ts` | player links: one recording's player with its own key |
| `src/server/files.ts` | ranged media, capped uploads (4 GiB), JSON bodies |
| `src/server/studio-routes.ts` | the studio's and the guests' admin routes |
| `src/store/config.ts` | `FORMREC_*` settings |
| `src/store/library.ts` | one folder per recording, atomic writes, events |
| `src/store/sessions.ts` | a take's state and its tracks, chunks appended in order, one writer per track |
| `src/store/sealed.ts` | the one seam every read and write of a relay's data folder goes through |
| `src/store/form-secrets.ts` | the family's key store: system keychain, or an encrypted file |
| `src/notices.ts`, `src/version.ts` | third-party notices; the version from `package.json` |

## How it works

Every `/api` route needs the run's token as a bearer header, or as `?token=` for media the video element fetches itself. The server sets no cookies. Deny by default: a change made with the run's token also needs the page key, and on person routes (settings, credentials, who may act, what reaches outside this computer) the window key. Outside agents send the MCP token instead; it opens only the agent routes, and the server asks the person before the changes among them.

Routes are tried in order: the core routes in `http.ts`, then the studio routes, then each feature's `routes` in the order of `src/features/index.ts`. Media come only from a fixed list of names (`MEDIA`, the demos' `DEMO_FILE`, `BRAND_FILES`); a request never chooses a file name.

`startServe` lends the app a host that can close it completely and open another data folder on the same port, which is how a workspace switch works without a restart. Every feature's `stop` must end everything it started, or the next workspace inherits it.

## The contract

1. Listen on 127.0.0.1 and answer only loopback host names (DNS rebinding).
2. Never serve a file by a name the request chose; library files come from a fixed list.
3. Recordings are private: folders 0700, files 0600. A saved recording is never overwritten by an upload.
4. Recordings are values: build a new object and save it. Writes are atomic.
5. No link handed out (MCP answers, the command line's JSON) carries the run's token; a recording's link carries its player key.
6. A new route that changes something belongs in the right set: open, page key, or window key.

## Gotchas

- Uploads whose details never arrive are swept after 24 hours.
- The desktop app's server runs on 8772 with `--desktop`; the command line's on 8770.
- `FORMREC_TOKEN` overrides the token made once in the data folder's token file.

## Related

[[Architecture]] · [[Feature-Modules]] · [[Studio-and-Guests]] · [[Agents-and-MCP]]
