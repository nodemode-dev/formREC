import { demosGuide } from './demos.js'

/** What formrec_guide returns: enough for an agent to write a walkthrough first time. */
export const GUIDE = `formrec makes walkthrough videos of a web UI. You write a walkthrough (JSON), formrec drives a
headless browser through it, records the page with a cursor, a highlight ring and captions,
and links every chapter to the UI and the code it is about.

Order: read the code and the UI first, write the walkthrough, call formrec_validate until every
code anchor says "ok", then formrec_record. formrec_get returns chapters with resolved code.

Walkthrough:
{
  "formrec": 1,
  "title": "Sign in and create a project",
  "summary": "optional, what the viewer will learn",
  "baseUrl": "http://localhost:5173",            // relative goto urls resolve against it
  "viewport": { "width": 1280, "height": 800 },  // optional
  "codebase": { "root": "/abs/path/to/repo", "repoUrl": "https://github.com/org/repo" },  // optional
  "steps": [
    {
      "id": "open-home",                          // lower case, digits, dashes; unique
      "title": "The home page",
      "say": "Everything starts on the home page.",   // caption; the step holds long enough to read it
      "action": { "kind": "goto", "url": "/" },
      "ui": { "route": "/", "label": "Home" },
      "code": [ { "path": "src/routes/home.tsx", "symbol": "HomePage" } ]
    },
    {
      "id": "new-project",
      "title": "Create a project",
      "say": "New Project opens the dialog.",
      "action": { "kind": "click", "target": { "role": "button", "name": "New Project" } },
      "code": [ { "path": "src/dialogs/new-project.tsx", "line": 12, "endLine": 40, "note": "dialog state" } ]
    }
  ]
}

Actions: goto {url, empty = baseUrl} | click {target} | hover {target} | fill {target, value} | press {key, target?}
| scroll {target} | wait {ms}. A target is {selector} or {role, name?} or {text}. "highlight"
(a target) rings an element without acting on it. "holdMs" holds a step longer.
Code anchors: {path (relative to codebase.root), line?, endLine?, symbol?, note?}. With a symbol
and no line, formrec finds the definition. Anchors outside the root are refused.

Studio takes and guests are made by a person in the FormRec window (Record), not over MCP: each
camera, screen and microphone is its own track, guests on the same network join with a six-digit
code and record themselves. formrec_list and formrec_get return those recordings too (source "person", with a track per source).

${demosGuide()}`
