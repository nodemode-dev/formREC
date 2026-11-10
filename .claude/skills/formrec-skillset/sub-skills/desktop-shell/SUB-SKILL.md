---
name: desktop-shell
description: Changes to FormRec's Tauri 2 desktop shell in src-tauri. Use for the window, the server sidecar, the app icons, bundling, signing and notarization, or the desktop app not finding its server. The shell is being written for 0.3.0; read src-tauri and its HASHOUT log before relying on this outline.
---

# desktop-shell

## Status

`src-tauri/` is being written for 0.3.0 by its own work stream. This outline is the family pattern it follows; where the code differs, the code and its HASHOUT log win, and this sub-skill should be updated to match.

## The family pattern

- **A thin Tauri 2 shell around the server.** As in form.md (Tauri around a server binary sidecar) and FormCut (a frozen engine sidecar), the window loads FormRec's loopback client; the server is the same `dist/src/cli.js serve` the checkout runs, started by the shell, on 127.0.0.1, with the run's token. The loopback and guest-listener rules hold unchanged inside the app.
- **One server, one library.** The desktop app and `formrec mcp` read the same data folder (`~/formrec` or `FORMREC_DATA`), so recordings an agent makes appear in the window.
- **Icons.** The official FormRec tiles for the app icon; the in-app mark (with shadow) at the size shown, dark on dark themes and light on light.
- **Release.** Per the family's `setup/build_release` in FormCut: macOS signing, notarization and the stapling retry. Delete any Rust `target/` folder after a local build (shared disk).

## For agents

Once the app ships, an MCP client still runs `formrec mcp` (or the checkout's `node dist/src/cli.js mcp`); the desktop app is where player links from `formrec_get` and `formrec_demos` open. If the app bundles its own CLI, `scripts/agents.mjs install` is the place to register it.
