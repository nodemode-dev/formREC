# 0.4.0 fixes: agent "missing"

Branch `fix040/missing`. Items from `docs/LOOM_PARITY.md`, "Gaps and wiring issues to fix": 34, 35, 36, 37, 38, 42, the extension half of 21, and every Partial row no other fix agent owns.

## Items

| Item | Rows | New status | What changed | Test that proves it |
| --- | --- | --- | --- | --- |
| 34 Bug Report mode | R2-37 (Missing), R4-65 (body content), R1-48 / R2-38 / R3-68 (console logs) | R2-37 **Done** (tab recordings); R4-65 stays Partial until item 7 (integrations reads `outputs["issue-*"].text`) lands, after which the issue body carries the bug report sections ai now writes | Extension: popup toggle, `lib/bugreport.js` page hook (MAIN world) and relay (isolated world) through `chrome.scripting`, no new permission (why not `chrome.debugger` in extension.md R2-37); report in storage.session, fitted under 1 MB; scoped `POST /api/extension/x/recordings/:id/bugreport` (only the browser that recorded the take); server bounds and redacts again, `extension.json` sidecar; owner `GET`/`DELETE /api/extension/recordings/:id/bugreport`. Player panel "Bug report" with marks on its timeline strip. ai: issue drafts, agent prompt and material carry Environment, Console errors, Failed requests | `tests/missing-bugreport.test.ts` "captures the tab, saves through the extension route, and reaches ai and integrations" (hook in real Chromium, report built by the extension's helpers, ai drafts, a Jira work item body through integrations' real code against the local fake), "lets only the browser that recorded a take attach its report"; `tests/missing-e2e.test.ts` (panel, seek from a mark); `tests/missing-web.test.ts` |
| 35 AI avatars | R2-45 (Partial) | **Done** as the honest local kind: a drawn face whose mouth follows the synthesised voice, labelled synthetic | `src/features/ai/avatar.ts` (WAV reader, mouth levels 0..3 at 25 a second), `POST /api/ai/recordings/:id/avatar`, `ai.json` `avatar`, `web/src/avatar-{logic,layer}.ts` stage layer, More menu toggle. Not a likeness of a person, not in exports or share pages | `tests/missing-apply.test.ts` "reads mouth levels from the voice-over the engine wrote" (stand-in engine writes a real WAV); `tests/missing-e2e.test.ts` (avatar visible, label, mouth moves while the voice plays) |
| 36 Personalized video | R2-41 (Missing) | **Missing, not built** | Nothing: the share page and its listener belong to the share feature, the item is low priority, and Loom retired the feature on 2026-09-30. What it would take: `{name}` variables in the share title and a labelled intro card on `web/src/share-view.ts`, the name from `boot.viewer` (the gated email) or `?name=`, styled in `web/styles/share.css` | none |
| 37 Apply AI outputs | R4-66 (Partial), R4-86 (Partial) | R4-66 **Done** (Jira), R4-86 **Done** | `src/features/ai/apply.ts`; `POST /api/ai/recordings/:id/apply` takes `{kind: overlays}` (annotate `addItems`, stable ids, re-apply replaces) and `{kind: jira-updates, which?}` (integrations `sendTo`, one work item per update); `GET .../jira-updates`; More menu actions that confirm first | `tests/missing-apply.test.ts` "puts the suggested overlays on the annotate track, once" (read back through `GET /api/annotate/:id`), "lists the Jira updates it would create, and says when Jira is not connected"; `tests/missing-bugreport.test.ts` (applied update reaches the Jira fake) |
| 38 Figma | R4-70 (Partial) | **Local equivalent**: frames as PNGs for Figma, and link previews where Figma can fetch them | `src/features/ai/figma.ts`, `GET /api/ai/recordings/:id/figma` (zip of a PNG per step plus README.txt), More menu Frames for Figma (PNG). No Figma plugin or API: link preview cards come from Figma's servers reading the share page's Open Graph tags, so only a share page at a public https address unfurls; said in README.txt and the parity rows | `tests/missing-apply.test.ts` "makes a zip of PNG frames named in order, with an honest README" |
| 42 Guide format | runner P-25 notes | **Done** | `src/mcp/guide.ts` includes `WALKTHROUGH_FORMAT` whole | `tests/missing-apply.test.ts` "formrec_guide carries WALKTHROUGH_FORMAT whole"; `tests/mcp-tools.test.ts`, `tests/mcp.test.ts` |
| 21 (extension half) | R1-54 | **Done** for the extension: Quick Record is Alt+Shift+Q | `extension/manifest.json`, Settings text | `tests/extension-manifest.test.ts` "binds its commands to keys no studio or desktop shortcut uses" (reads the studio's `SHORTCUTS` and desktop's `DEFAULT_SHORTCUTS`; desktop confetti's Alt+Shift+C is the other agent's half) |

## Partial rows no other fix agent owns

Every Partial row in the audit's tables was checked against items 1 to 33 and 39 to 43:

| Rows | Owned by item |
| --- | --- |
| R1-14 | 12, 13 |
| R1-19, R1-34, R2-05 | 5 |
| R1-41 | 14 |
| R1-42, R1-49, R2-13, R2-46 | 4 |
| R1-46, R1-47, R4-75 | 9 |
| R3-01, R3-26 | 39 |
| R3-21, R4-82 | 20 |
| R3-27, R3-33 | 16 |
| R3-38 | 17 |
| R3-43 | 6 |
| R3-45, R3-46, R3-47, R3-49, R3-50 | 2 (R3-46 also 31) |
| R3-52, R3-54, R3-57 | 1 |
| R3-59, R4-79 | 15 |
| R3-63 | 3 |
| R4-25, R4-26, R4-35, R4-40 | 8 (R4-25 also 31) |
| R4-37 | 18 |
| R4-65 | 7 (its content: 34, this branch) |
| R4-74 | 23 |
| P-02 | 10 |
| P-03 | 40 |
| P-10 | 11 |
| P-11 | 28 |
| P-14 | 41 |
| R2-45, R4-66, R4-70, R4-86 | 35, 37, 38 (this branch) |

None is left over: every Partial row belongs to a numbered item. The two Missing rows (R2-37, R2-41) are items 34 and 36.

## Numbers

- `npm run check`: clean.
- New tests: `tests/missing-bugreport.test.ts` (3), `tests/missing-apply.test.ts` (7), `tests/missing-e2e.test.ts` (2), `tests/missing-web.test.ts` (3); changed: `tests/extension-manifest.test.ts` (+1).
- Layout shift, player with the Bug report panel open and the avatar drawn, Chromium at 4x CPU: 0.000013 (budget 0.001); a recording without a report: under 0.001.

## Not done

- Item 36 (R2-41) is not built (above).
- The service worker's injection and relay run only after a person starts a tab capture, which Playwright cannot do; the hook itself, the report helpers, the route, the panel and the ai and integrations ends are tested.
- No MCP tool reads the bug report directly; agents get it in `formrec_ai_material` and `formrec_agent_prompt` (adding a tool needs `npm run agents:sync` in the agents feature's files).
- The integrations "Send to Jira" of a whole recording carries the bug report sections only once item 7 makes `subject.ts` read `outputs["issue-jira"].text`.
