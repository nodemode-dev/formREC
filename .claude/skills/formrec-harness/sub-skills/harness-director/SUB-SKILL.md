---
name: harness-director
description: Plans a broad FormREC job before any tool runs. Use when the person asks for a tour of a whole app, a set of walkthroughs (one per feature or screen), onboarding videos, a stale walkthrough redone after the code changed, or anything that mixes walkthroughs, studio takes and demos.
---

# harness-director

## Intake

Write down, before any recording:

1. The person's words, unparaphrased: the app, the audience, what the viewer should be able to do afterwards.
2. Where the app runs (a dev server's URL and port) and whether it is running. FormREC records a page that answers; it does not start the app.
3. The codebase root, and whether FormREC was given it (`--codebase` or `FORMREC_CODEBASES`). `formrec_validate` with one anchor answers that: `outside-root` or `no-codebase` means not.
4. `formrec_list`: recordings that exist, so an old walkthrough is updated rather than duplicated.

## Build the plan

One row per recording:

| Recording | Audience | Steps (ids) | Base URL | Codebase | Est. length |
| --- | --- | --- | --- | --- | --- |

- A recording is one task a viewer can follow: 4 to 15 steps, 1 to 4 minutes. Split a whole-app tour into one per area.
- Length is about the sum of the captions' reading time plus the actions; long captions make long videos.
- A studio take, a podcast or an interview is a row for the person, not for the agent: say what to press (see `studio-and-guests`).
- When the person only wants to see what FormREC makes, the plan is one line: `formrec_demos` and the link (see `demos`).

Show the plan and get a yes before recording more than one.

## Work

Per row, the loop in `walkthroughs`: write, validate until every anchor is `ok`, record, check `failedSteps`. Keep going past a failed row: note its error, finish the others, come back.

## Close

`formrec_list`, then per row: done (id, duration, chapters, player link), failed (the step and FormREC's error), skipped (why). Nothing claimed that `formrec_get` does not show.
