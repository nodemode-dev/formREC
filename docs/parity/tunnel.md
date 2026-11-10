# Tunnel (public links with no server)

Code: `src/features/tunnel/` (model, store, binary, supervisor, runtime, routes, mcp), `web/src/features/tunnel.ts`, `web/styles/tunnel.css`. Tests: `tests/tunnel-*.test.ts`.

| Part | How FormRec does it | Test |
| --- | --- | --- |
| Quick tunnel | `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`; the https://<name>.trycloudflare.com URL is read from the log | tunnel-providers, tunnel-supervisor |
| Named tunnel | `cloudflared tunnel --no-autoupdate run` with the token in `TUNNEL_TOKEN`; host name is the person's; token 0600, write-only | tunnel-supervisor, tunnel-e2e |
| Custom command | `{port}` placeholder, URL pattern, presets for Tailscale Funnel and ngrok; no shell | tunnel-providers, tunnel-supervisor |
| Finding and fetching cloudflared | PATH, then `<data>/bin`; Download fetches the latest GitHub release asset over HTTPS after a click | tunnel-providers |
| Origin | `PublicShareServer` on 127.0.0.1:8776, hardened (lower limits, empty front page), viewer address from CF-Connecting-IP or the last X-Forwarded-For hop | tunnel-origin |
| Share links | origin source order 20 from `<data>/tunnel/state.json` while its pid lives | tunnel-origin |
| Lifecycle | Settings, Public link; the share dialog; app start when it was on; `formrec_tunnel` | tunnel-supervisor, tunnel-e2e, tunnel-mcp |

Loom rows this feature serves (all tests ran on the audit base; `tunnel-supervisor` "custom: runs the person's command" failed once under load because it read the log before the second line arrived, and its assertion now waits for it). No test ran a real cloudflared, Tailscale or ngrok: the supervisor is tested against a fake command, and the download against a fake release server.

| Row | Loom feature | What FormRec does | Where | Verified |
| --- | --- | --- | --- | --- |
| R3-62 | Live share pages for people off the network | A quick tunnel (random `trycloudflare.com` name), a named tunnel on the person's own host name, or their own command (Tailscale Funnel, ngrok) puts the share server on the internet while the app runs; the tunnel link comes before the LAN links in the share dialog, the Shared list and the MCP tools. For links that work with the computer off, use the relay (`relay.md`). | `src/features/tunnel/` | `tunnel-supervisor`, `tunnel-providers`, `tunnel-origin`, `tunnel-e2e` (layout shift 0), `tunnel-mcp` |
| R3-03, R3-05, R3-06 | Privacy, spaces and "Shared with me" away from the LAN | The tunnel origin is share's `PublicShareServer`, so password, people, workspace, closed-space and sign-in gates run unchanged; its front page lists nothing to a stranger, shows a signed-in viewer only their own shares, and disallows robots; cookies are Secure and HttpOnly; limits are stricter than the LAN's and key on `CF-Connecting-IP`. It answers only the share routes: no owner API, no token. | `src/features/share/` over the tunnel origin | `tunnel-origin` (front page, own shares only, share routes only, cookies, limits, forwarded-for) |
| R3-57, R3-58 | Owner told of views and comments | The integration apps are mounted at `/apps/<id>/` on the tunnel with settings kept on this computer (0600); a comment becomes a Slack DM with a tunnel link at its time, an identified view writes a Salesforce Task and a HubSpot timeline event; the apps stop answering when the tunnel stops. | `src/apps/`, tunnel origin | `apps-host-tunnel` |

Vendor documentation relied on:

- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/run-parameters/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/
- https://github.com/cloudflare/cloudflared (cmd/cloudflared/tunnel/quick_tunnel.go, connection/observer.go)
- https://tailscale.com/kb/1311/tailscale-funnel
- https://ngrok.com/docs/agent/cli/ and https://ngrok.com/docs/agent/cli-api.md
