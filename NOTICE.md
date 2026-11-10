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

## Demos and art

| File | Source | Licence |
|---|---|---|
| `demos/self-tour/*` | recorded by FormRec from this repository (`scripts/make-demos.mjs`) | Apache-2.0 |
| `demos/studio-guest/*` | pictures generated with FFmpeg, voices synthesised with FFmpeg's flite filter (CMU Flite, BSD-style), recorded by FormRec; see its CREDITS.md | Apache-2.0 |
| `assets/app-icon/*` | drawn for FormRec (SVG) | Apache-2.0 |
| `docs/images/*` | screenshots of FormRec | Apache-2.0 |

No third-party media, fonts or icons ship with FormRec.
