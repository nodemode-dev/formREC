---
name: release
description: FormREC releases and repository hygiene. Use for a version bump, the CHANGELOG, NOTICE.md rows, the HASHOUT logs, remaking the demos, CI workflows, and commit rules.
---

# release

## Versions

X.YY.Z. The release commit is last and moves every version site together: package.json, package-lock.json (twice), the README badge (alt text and URL), the CHANGELOG heading. tests/version-sites.test.ts holds them together. It also moves the HASHOUT "Current build version" lines in `src/HASHOUT_LOG.md` and `web/HASHOUT_LOG.md`.

## HASHOUT logs

Each decision gets an entry, newest last: a heading with the version and an anchor, `refers-to` (files and symbols), `logged`, then why. Read the relevant entries before changing a subsystem; write one for any decision a later reader would otherwise undo.

## NOTICE.md

Every new dependency, shipped file or piece of art gets a row: package or file, licence, use or source.

## Demos

`npm run build && node scripts/make-demos.mjs` remakes both demos from nothing. Exported demos drop this computer's codebase path, the commit and forge links. After a remake, `node scripts/agents.mjs sync` (chapter titles appear in the tool reference).

## CI

`.github/workflows/ci.yml`: npm ci, Playwright Chromium, check, build, coverage. `.github/workflows/agents.yml`: build, then `node scripts/agents.mjs sync --check`.

## Commits

Conventional subjects that say what changed; a body with why and what was checked. Author and committer `nodemode-ai <mackin@nodemode.ai>` for nodemode-ai's own work; working for a contributor, commit under the contributor's own name and GitHub email, and never re-author, re-sign, squash or rebase anyone else's commits. No `Co-Authored-By:`, `Claude-Session:` or other trailer; pull requests carry no "Generated with" line.
