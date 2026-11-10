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

Vendor documentation relied on:

- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/run-parameters/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/
- https://github.com/cloudflare/cloudflared (cmd/cloudflared/tunnel/quick_tunnel.go, connection/observer.go)
- https://tailscale.com/kb/1311/tailscale-funnel
- https://ngrok.com/docs/agent/cli/ and https://ngrok.com/docs/agent/cli-api.md
