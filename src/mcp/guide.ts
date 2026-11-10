import { demosGuide } from './demos.js'

/** What formrec_guide returns: enough for an agent to write a walkthrough first time. */
export const GUIDE = `FormRec records any app, website or desktop, like Loom: a person records in the FormRec window,
and an agent records walkthroughs of any website or web app over MCP (a public site, a product
someone else built, a staging server, or your own dev server). You write a walkthrough (JSON),
FormRec drives a headless browser through it and records the page with a cursor, a highlight
ring and captions, one chapter per step. Code anchors are optional: when you also have the
site's code, a step can link to the code behind it.

Order: look at the site first (and its code, if you have it), write the walkthrough, call
formrec_validate until problems is empty, then formrec_record (it sends progress per step and
stops when you cancel it or after maxMinutes). Check failedSteps, then formrec_get. Afterwards:
formrec_rename sets the title and summary, formrec_open_in_formcut hands it to the FormCut
editor, formrec_delete removes it (ask the person first). The feature tools (editing, transcripts,
sharing, comments, folders and more) take the same recording id.

A website, no code:
{
  "formrec": 1,
  "title": "Find a train on the timetable",
  "baseUrl": "https://example.com",
  "steps": [
    { "id": "home", "title": "Home", "say": "Start on the home page.", "action": { "kind": "goto", "url": "/" } },
    { "id": "search", "title": "Search", "say": "Type the station.", "action": { "kind": "fill", "target": { "role": "searchbox" }, "value": "Leeds" } }
  ]
}

An app you are building, with code anchors:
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
Code anchors (optional, only with a codebase): {path (relative to codebase.root), line?, endLine?,
symbol?, note?}. With a symbol and no line, formrec finds the definition. Anchors outside the root
are refused. Without a codebase a step simply has no "code"; that is normal for a website.

Studio takes and guests are made by a person in the FormRec window (Record), not over MCP: any
screen, window or app, camera and microphone is its own track, guests on the same network join with a six-digit
code and record themselves. formrec_list and formrec_get return those recordings too (source "person", with a track per source).

${demosGuide()}`
