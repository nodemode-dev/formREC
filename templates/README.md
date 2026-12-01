# FormREC templates

Starting points FormREC creates recordings from. `index.json` lists each one with its name and description.

- `scripts/` (26): Markdown scripts for the studio's Script mode. In the studio, open Script, choose Script file (Markdown or text) and pick one; each paragraph is shown in turn and becomes a chapter as you read. Replace the [bracketed] parts with your own words.
- `walkthroughs/` (15): walkthroughs of FormREC's own views, each step linked to the code that draws it. From the repository root, `formrec validate templates/walkthroughs/FILE.json --codebase .` checks one and `formrec record templates/walkthroughs/FILE.json --base-url "$(formrec url)"` records it headless while FormREC runs. Copy one and change its steps to make a walkthrough of your own app.

Apache-2.0, as the rest of the repository.
