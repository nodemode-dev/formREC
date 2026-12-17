# Walkthroughs and Agents

An agent can make a FormREC recording with no person: it looks at a website, writes a walkthrough (steps in JSON), and FormREC plays it in a headless browser with a cursor, a highlight ring and captions, recording the page as it goes. Agents can also run anything you can do in the window, asking you before they delete, publish or turn on a camera, microphone or screen. This page is for the person; [[Agents-and-MCP]] is the developer side.

## Connect an agent

| Way | How |
| --- | --- |
| In the app | Preferences, **Agents** (or FormREC, Connect an Agent..., or Help, Connect an Agent over MCP). Claude Code, Codex, Cursor, Claude Desktop and VS Code each have the exact text to paste, a Copy button, Connect (writes it for you, with a backup) and whether it is connected |
| From a terminal | `formrec agents install` (from a checkout, `./formrec agents install`) connects Claude Code, Codex and Cursor; name `desktop` or `vscode` to add those, `--dry-run` to see the change. `formrec agents status` says what is connected |
| Claude Code plugin | `/plugin marketplace add nodemode-dev/formREC`, then `/plugin install formrec@formrec` |
| Over HTTP | the app serves the same tools at `/mcp` with the MCP token (Preferences, Agents, Over HTTP). Agents elsewhere sign in through your relay with OAuth 2.1 |

## The agent dock

View, **Agent Dock** (Ctrl+J, Cmd+J on a Mac) opens terminal tabs at the foot of the window: a shell, Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode and Ollama (found on this computer, or a server answering at the Ollama address in Preferences, AI), and Ask your recordings as its Chat tab. The dock says whether each program is installed; a missing one has an **Install** button that runs the maker's own installer in a tab. Preferences, Agents, "Show the agent dock" shows or hides it. Terminals need the terminal add-on that ships with the app; where it cannot load, the dock says so and the rest still works.

## Agents ask first

An agent outside the window (the MCP token, `formrec mcp`, the relay's bridge) that calls a tool which changes something waits while the window asks you, per call and per tool, with the arguments it sent:

- **Deny**, **Allow once** or **Always** for that tool;
- refused after 90 seconds, and refused at once when no FormREC window is open;
- reading is never asked about; agents started in the dock are yours and are not asked.

Preferences, Agents, **Always allowed** lists the tools you chose Always for. **Player links**, Rotate makes every player link handed out so far stop working; a player link opens one recording's player and nothing else.

Through the relay, **What the bridge offers** chooses Everything, No destructive tools or Read only, and **Never offer these tools** withholds tools by name.

## Make a walkthrough with an agent

1. Connect the agent.
2. Ask it to read `formrec_guide`, then write a walkthrough of the site (any http or https address: a public site, a staging server, a product someone else built).
3. It checks the steps with `formrec_validate` and records with `formrec_record`. Each step becomes a chapter; secrets on the page (passwords, card fields, one-time codes, anything that looks like a key or token) are covered before a frame is captured.
4. The recording appears in the Library, marked Made by an agent.

The headless recorder needs Playwright's Chromium: Help, **Install the Recorder Browser...** in the desktop app downloads it once. Walkthroughs can also link chapters to code, by a line, a range of lines or a symbol (for example src/app.ts:42, src/app.ts:10-30 or src/app.ts#handleSave); FormREC reads code only inside the codebases it was given.

## Interactive demos

The recording's menu, **Interactive demo** turns a walkthrough, or a studio or extension take with recorded clicks, into a click-through demo: a picture per step, a hotspot, the step's words, Back and Next, and an end card.

- **Add hotspot**, **Remove hotspot**, Hide and Show steps; **Build** or **Rebuild**.
- **Translate** into any language the transcript has.
- **Demo link** (share the recording first), **Export zip** for an offline copy.
- Demo insights: **What viewers did**.

## Variants

A walkthrough that declares `{{variables}}` is recorded once for each row of a CSV or JSON file: the player's **Variants** panel (Value sets as CSV or JSON, **Record variants**), `formrec variants`, or an MCP tool. No variable may carry a secret.

## Freshness

For an agent walkthrough, the **Freshness** panel checks whether the site still matches each step, and `formrec rerecord ID` makes a new version keeping the old one.

## Related

[[User-Manual]] · [[Manual-Settings]] · [[Agents-and-MCP]] · [[Walkthrough-Recorder]]
