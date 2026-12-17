# Walkthrough Recorder

The walkthrough recorder makes a recording with no person. An agent (or a person) writes a walkthrough: steps with actions, targets, captions, and optionally code anchors. FormREC validates it, opens the site in a headless Chromium through Playwright, plays each step with an injected cursor, highlight ring and caption bar, records the page, and saves a recording whose chapters are the steps. Freshness checks later whether the site still matches; variants record one walkthrough once per row of values.

## Layout

| Path | What lives there |
| --- | --- |
| `src/model/walkthrough.ts` | the walkthrough format (steps, actions, targets, UI and code anchors), parsed with zod |
| `src/model/recording.ts`, `src/model/anchor-text.ts` | a finished recording with resolved anchors; anchors typed as text |
| `src/anchors/codebase.ts` | the codebase roots an operator gave; a walkthrough's root must sit inside one |
| `src/anchors/resolve.ts` | inside-root check through symlinks, symbol lookup, range check, snippet |
| `src/anchors/git.ts` | the head commit and forge links |
| `src/runner/headless.ts` | drives Playwright with video recording |
| `src/runner/overlay.ts` | the cursor, ring and caption bar injected into the page |
| `src/runner/locate.ts` | targets to locators, and the reading time |
| `src/runner/redact.ts`, `src/runner/secrets.ts` | covers passwords, card fields, one-time codes and secret-looking text before a frame is captured |
| `src/runner/login.ts`, `src/runner/states.ts` | `formrec login`: sign in to a site once and keep the signed-in state |
| `src/runner/browsers.ts` | finding Playwright's Chromium |
| `src/wtdiff/` | freshness: baselines, fingerprints, compare, replay, re-record, schedule |
| `src/variants/` | variants: values, substitution, runs |
| `src/mcp/guide.ts` | what agents read first (`formrec_guide`) |
| `examples/`, `templates/walkthroughs/` | example walkthroughs; 15 walkthroughs of FormREC's own views |

## How it works

1. `formrec validate` (or `formrec_validate`) parses the walkthrough and, if it has code anchors, resolves them at the checked-out commit without recording.
2. `formrec record` (or `formrec_record`) opens the base address in Chromium, headless unless `--headed`, and for each step locates the target, moves the cursor, acts, shows the caption for its reading time and marks the chapter.
3. The redaction cover runs in the page before each frame (switch it off with `--no-redact` or Preferences, Redaction).
4. The video, chapters, captions and the walkthrough itself are saved as a recording made by an agent.
5. `formrec check` compares a recording with the site now; `formrec rerecord ID` makes a new version keeping the old one.

Anchors that no longer match say so (`missing-file`, `line-out-of-range`, `symbol-not-found`), so a stale walkthrough is visible.

## The contract

1. Code anchors and walkthroughs are untrusted input. The codebase root a walkthrough names must sit inside a root the operator gave (`--codebase`, `FORMREC_CODEBASES`, else the starting folder unless that is the home folder or the root). Never read a file outside it, including through symlinks.
2. Never show secret-looking files (.env files, keys, credentials, and anything in .git, .ssh or .aws folders).
3. The headless runner opens http and https only.
4. A recording has a deadline and every overlay call is bounded: the toured page can tamper with the overlay, so its calls never fail or hang a step.
5. No variable in a variants file may carry a secret.

## Gotchas

- Playwright's Chromium is not bundled with the desktop app; Help, Install the Recorder Browser downloads it. From a checkout, `npx playwright install chromium`.
- Recording is real time: a long walkthrough takes as long as it plays. `formrec_record` takes `maxMinutes`, and `formrec_job_start` runs it in the background.
- Agent walkthroughs are not available on Android.

## Related

[[Architecture]] · [[Agents-and-MCP]] · [[Manual-Walkthroughs-and-Agents]]
