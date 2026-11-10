---
name: verification
description: Checks FormRec work before it is reported. Use before telling the person a walkthrough is recorded, a recording is fixed, or a demo link is right.
---

# verification

Report only what a tool returned in this session.

| Claim | Check |
| --- | --- |
| The walkthrough is valid | the last `formrec_validate` returned `problems: []` |
| It is recorded | `formrec_record` returned an `id` and `failedSteps: []` |
| It is in the library | `formrec_list` shows the id |
| Chapter X is at m:ss | `formrec_get` chapter `startMs` |
| The code is linked | `formrec_get` anchors with `status: ok` and a `commit` |
| Open the demo here | the `player` link from `formrec_demos`, and FormRec is running |

When a check fails, say which and what FormRec answered, in its own words. A recording with failed steps is saved and usable, but say which steps failed.
