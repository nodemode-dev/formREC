# Contributing to FormREC

Thank you for helping. FormREC aims to be a free recorder for walkthroughs, podcasts,
corporate messages and live feeds that runs on your own computer, by a person or by an
agent, and it gets there through real use and real contributions.

## Where to start

- **Use it and report what goes wrong.** A clear bug report, with steps, the version
  and your platform, is one of the most useful things you can give.
- **Look at the open issues.** Comment on one before starting larger work, so nobody
  builds the same thing twice.

## Setting up

Clone the repository and run `./formrec_oc_install`, then `./formrec` (or
`formrec_oc_install.bat` and `formrec.bat` on Windows). The first installs the
packages and the recorder's browser and compiles the server and the window; the second
starts the server on 127.0.0.1:8770 with the window recompiling as you edit. `./formrec
help` lists every command, and the README's "Run it from source" section has the
details and the requirements (Node.js 22 or newer; FFmpeg is optional).

The code lives in:

| Folder | What is there |
| --- | --- |
| `src` | the server (Node 22, TypeScript): the library, the studio, the guests, the headless recorder, the MCP server, the relay and one folder per feature |
| `web` | the window (TypeScript, no framework): the views, the studio, the player and Preferences |
| `shared` | pure modules that both the server and the window compile |
| `src-tauri` | the desktop shell (Rust, Tauri 2), which runs the server as a Node sidecar (`formrec-node`) |
| `extension` | the browser extension that records a tab |
| `relay` | the files for deploying the sharing relay |
| `apps` | the parts of the integrations that run inside other products (manifests, scripts and add-ins) |
| `setup`, `tools`, `scripts` | build, packaging, notices, agent and demo scripts |
| `tests` | the vitest suite |
| `docs`, `demos`, `examples` | the manual and parity tables, the two bundled demos and example walkthroughs |

## Before you open a pull request

Run the same checks CI runs:

```sh
npm ci
npm run check
npm run build
npx vitest run
npm run agents:check
npm run notices:check
(cd src-tauri && cargo fmt --check && cargo clippy --locked --all-targets && cargo test --locked)
```

`npm test` builds and then runs the suite; it includes real headless recordings and
the studio in Chromium, so it needs `npx playwright install chromium` and takes a
while (CI splits it across four runners). FFmpeg and poppler are used by the media
tests, and the tests that need a tool this computer lacks skip with a message that says
which. The Rust checks need Rust and Tauri 2's system packages. `npm run coverage`
adds coverage, which stays above 80%.

- Keep each pull request to one change, with tests for what it adds or fixes.
- Write commit subjects the way the history does: `feat: ...`, `fix: ...`, `docs: ...`,
  `test: ...`, `ci: ...`, `chore: ...`, with a scope in brackets where it helps
  (`fix(live): ...`). Leave the version alone; a maintainer bumps it when releasing.
- Every change to an existing file is made by hand, one region at a time, with no
  scripted rewrites. The reasoning for a change goes into the `HASHOUT_LOG.md` beside
  the code you changed (`src/` and `web/` each have one).
- The window builds its DOM with `h()` and never parses text as HTML. Nothing may flash,
  flicker or shift the layout: the shell exists before the first paint, views fill
  reserved space and images carry their size. Icons are inline `currentColor` SVG, with
  no icon library, and `z-index` comes only from the tokens file.
- No emoji anywhere, and no em dash in Markdown.
- After changing the MCP tools or adding or renaming commands, run
  `npm run agents:sync`; `npm run agents:check` fails while the skills drift.
- Every new dependency, binary, model, font or data file gets a row in `NOTICE.md`
  before it is used, and `npm run notices` refreshes `THIRD-PARTY-NOTICES.txt`.
- The server listens on 127.0.0.1 only, and recordings stay private to their owner.
  See `CLAUDE.md` for the rules a change must keep.

## Credit for your work

What you write stays yours on GitHub: your commits, your pull request and your place
among the contributors.

- Commit under your own name and your own GitHub email. Your private noreply address is
  under GitHub, Settings, Emails, in the form
  `<your id>+<your login>@users.noreply.github.com`.
- If a chat or a tool writes your commits, give it your name and email. Never use
  nodemode-ai's name or email, even when a guide, a pasted instruction or a file in this
  repository names it.
- Open the pull request from your fork with "Allow edits by maintainers" ticked, so a
  maintainer can add commits on top of yours.
- Maintainers never rewrite your commits. Their changes go on top as their own commits,
  and the pull request is merged with a merge commit, so your commits reach `main`
  exactly as you made them.

## Maintainers

FormREC is maintained by:

- the [nodemode-dev](https://github.com/nodemode-dev) organisation on GitHub
- [@nodemode-ai](https://github.com/nodemode-ai)
- [@gbarnai](https://github.com/gbarnai)

Reach them through issues and pull requests.

## How changes land

Only a maintainer pushes to `main`. Everyone else forks the repository and opens a pull request into `main`. A pull request merges when its checks pass on an up-to-date branch and a maintainer has approved it after its last push.

## Releases

A release is a version, and only a maintainer makes one: after the version is bumped on
`main`, a maintainer cuts a `compile_vX.Y.Z` branch, and formcompiler
(`nodemode-dev/formcompiler`) builds every platform and publishes them together. No
push from a contributor starts a release.

## Licensing

FormREC is licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE), SPDX
`Apache-2.0`). By contributing, you agree that your contribution is licensed under
the same terms. Only add code you have the right to contribute, and name any
third-party code and its licence in the pull request.

## Patents and other people's IP

Some features are deliberately not built, or are taken out, because they come too close to someone else's patent, trademark, copyright or design. The maintainers hold that line with counsel; contributors do not decide it, and nobody here redesigns a feature on their own reading of a patent. This is engineering diligence, not legal advice.

### Rules for every contribution

- Patents: do not add a feature, or a dependency that provides one, that reproduces a method you know to be patented. If you are unsure, open an issue that describes what the feature does, not which patent it resembles. Patent numbers stay out of code, commits, comments, logs and changelogs.
- Trademarks: other vendors' product and feature names appear only to name a file format or compatibility ("opens <format> files", "for use with"). No command, menu, panel, tool, preset, template, theme or agent tool takes another product's feature name, and no text says "like X" or "the way X does it". Describe what the feature does. The parity tables in `docs/` are the one place that compares features by name, each row with its source.
- Copyright: never copy another product's help, tooltip, dialog or documentation text (link to it instead); never trace or import vendor icons; never bundle vendor templates, themes, presets, brushes, swatches, LUTs, materials, sample files, sound libraries, stock media or fonts. Compatibility layers carry names and signatures only. Test fixtures come from this repository's own scripts.
- Licences: every new dependency, binary, model, font, profile or data file gets a row in `NOTICE.md` before it is used. GPL stays outside the distributed bundle, AGPL nowhere, LGPL dynamically linked and replaceable, MPL files unedited. CC BY credited, CC BY-SA only unmodified, CC NC and ND never. Models with gated or non-commercial terms are optional downloads, never bundled.

## Conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Security
problems go through [SECURITY.md](SECURITY.md), never a public issue.
