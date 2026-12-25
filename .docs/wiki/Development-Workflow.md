# Development Workflow

How changes are made to FormREC: the rules in `CLAUDE.md`, the checks CI runs, and how a change gets to main. The branch model is in `.docs/BRANCHING.md`; releases are on [[Releasing]]. `CONTRIBUTING.md` is the short version for outside contributors.

## Conventions

| Rule | What it means |
| --- | --- |
| Surgical edits | edits to existing files are made by hand, one region at a time; no scripted rewrites, no patches |
| HASHOUT logs | why a thing is the way it is goes into the `HASHOUT_LOG.md` beside the code (`src/`, `web/`, `src-tauri/`, `setup/`, `scripts/`, `android/`), with the version and a US Eastern time |
| No comments in code | near-zero comments; the reasons live in the logs and in each file's header |
| Zero flash, zero layout shift | the shell exists before the first paint, views fill reserved space, images carry their size; icons are inline `currentColor` SVG |
| DOM | built with `h()`; text never parsed as HTML; elements found by data attributes |
| No emoji, no em dash in Markdown | anywhere |
| Versions | X.YY.Z with dots; the release commit is last and moves every version site together |
| Commits | nodemode-ai's own work as `nodemode-ai <mackin@nodemode.ai>`; a contributor, and any chat or agent working for one, under the contributor's own name and GitHub email; nobody else's commits are re-authored, re-signed, squashed or rebased; no `Co-Authored-By:`, `Claude-Session:` or other attribution trailer; no "Generated with" line in pull requests |
| Dependencies | every new dependency or shipped file gets a `NOTICE.md` row; `npm run notices` rewrites `THIRD-PARTY-NOTICES.txt` |
| Names | the app is FormREC where people read it; the command, package, `formrec_*` tools, `FORMREC_*` variables and the `~/formrec` folder stay lower case |

## What CI checks

| Workflow | When | What |
| --- | --- | --- |
| `.github/workflows/ci.yml` | every push to main and every pull request | **check**: `npm run notices:check`, `npm run check`. **test**: build, FFmpeg and Chromium, then the critical-path suite (`vitest.critical.config.ts`). **desktop**: Tauri's Linux packages, `cargo fmt --check`, `cargo check`, `cargo clippy`, `cargo test` on `src-tauri`, and the desktop scripts parse |
| `.github/workflows/agents.yml` | every push to main and every pull request | build, `npm run agents:check` (the harness tool references regenerated from the live server, `.agents/skills` mirroring `.claude/skills`, the skills, their `EVALS.json` and `.claude-plugin` within the family's limits), `agents status` |
| `.github/workflows/full-suite.yml` | started by hand (Actions, full suite, Run workflow) | every test file with coverage in four shards, with FFmpeg, poppler and Robolectric's Android jar |
| `.github/workflows/wiki.yml` | push to main touching `.docs/wiki/` | publishes the wiki |

The owner's rule is that a pull request's checks finish within seven minutes, which is why pull requests run the critical-path suite and the full suite is manual. Add a file to `vitest.critical.config.ts` only if it covers a core path and is quick. Keep coverage above 80% (`npm run coverage`).

Runs that need a real desktop or toolchain each have a test that skips with a clear message when the tool is missing: the built Linux app on Xvfb (`setup/linux_desktop_run.mjs`), the extension's real tab capture (`setup/extension_capture_run.mjs`), the Android and iOS companions, the X11 display feed, and Tesseract.

## A change, start to finish

1. Branch from main: `feat/<topic>`, `fix/<topic>`, `docs/<topic>` or `chore/<topic>`.
2. Make the change by hand. Add the `HASHOUT_LOG.md` entry beside it. A new UI action is a command in `web/src/features/registry.ts`.
3. Run `npm run check`, `npm run test:critical` (or the files you touched with `./formrec test <files>`), and `npm run agents:check` if tools changed.
4. Commit under the identity the Commits row above gives. The owner signs and pushes the owner's own work with `fpush` (or `formpr`), which opens the pull request; a contributor opens one from a fork.
5. The pull request merges into main with a merge commit when CI passes. Never squash, never rebase-merge.

## Related

[[Releasing]] · [[Getting-Started]] · [[Troubleshooting]]
