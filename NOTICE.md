# Notices

FormRec is licensed under Apache-2.0 (see LICENSE). It uses and ships the following.

## Dependencies

| Package | Licence | Use |
|---|---|---|
| @modelcontextprotocol/sdk | MIT | the MCP server (`formrec mcp`) |
| playwright | Apache-2.0 | the headless recorder for agent-made walkthroughs; Chromium is downloaded by `npx playwright install chromium`, not shipped |
| selfsigned | MIT | the certificate the guest listener makes for this computer |
| zod | MIT | parsing walkthroughs and recordings |

Development only: typescript (Apache-2.0), vitest and @vitest/coverage-v8 (MIT), @types/node (MIT).

## Desktop app

| Component | Licence | Use |
|---|---|---|
| Node.js 22 runtime | MIT, with the licences of the libraries it bundles (shipped as `app/NODE_LICENSE`) | runs `formrec serve --desktop` inside the app; downloaded from nodejs.org by `setup/stage_desktop` and checked against `setup/node-runtime.sha256` |
| tauri, tauri-build and the Tauri plugins in `src-tauri/Cargo.toml` (single-instance, shell, dialog, opener) | MIT or Apache-2.0 | the desktop window, the sidecar, the native menu |
| the crates in `src-tauri/Cargo.lock` | MIT or Apache-2.0 (each crate's own) | linked into the desktop shell |
| the production npm dependencies above | as listed | staged into the app's resources without install scripts or browsers |

## Demos and art

| File | Source | Licence |
|---|---|---|
| `demos/self-tour/*` | recorded by FormRec from this repository (`scripts/make-demos.mjs`) | Apache-2.0 |
| `demos/studio-guest/*` | pictures generated with FFmpeg, voices synthesised with FFmpeg's flite filter (CMU Flite, BSD-style), recorded by FormRec; see its CREDITS.md | Apache-2.0 |
| `assets/app-icon/*`, `src-tauri/icons/*` | FormRec's official app icons (tile, dark and light) from nodemode.ai, resized | all rights reserved by nodemode.ai; not covered by Apache-2.0 |
| `web/brand/*` | FormRec's official in-app mark (with drop shadow, dark and light) and icon from nodemode.ai, cropped and resized | all rights reserved by nodemode.ai; not covered by Apache-2.0 |
| `web/views.css`, `web/src/view-kit.ts`, `web/src/meter.ts` | written for FormRec; the icons are drawn inline as SVG | Apache-2.0 |
| `.claude/skills/*`, `.agents/skills/*` | written for FormRec; `references/tools.md` is generated from the MCP server | Apache-2.0 |
| `docs/images/*` | screenshots of FormRec | Apache-2.0 |

No third-party media, fonts or icons ship with FormRec.
