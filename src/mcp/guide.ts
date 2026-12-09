import { demosGuide } from './demos.js'
import { WALKTHROUGH_FORMAT } from '../runner/format-doc.js'

/** What formrec_guide returns: enough for an agent to write a walkthrough first time. */
export const GUIDE = `FormREC records any app, website or desktop, like Loom: a person records in the FormREC window,
and an agent records walkthroughs of any website or web app over MCP (a public site, a product
someone else built, a staging server, or your own dev server). You write a walkthrough (JSON),
FormREC drives a headless browser through it and records the page with a cursor, a highlight
ring and captions, one chapter per step. Code anchors are optional: when you also have the
site's code, a step can link to the code behind it.

Order: look at the site first (and its code, if you have it), write the walkthrough, call
formrec_validate until problems is empty, then formrec_record (it sends progress per step and
stops when you cancel it or after maxMinutes). Check failedSteps, then formrec_get. Afterwards:
formrec_rename sets the title and summary, formrec_open_in_formcut hands it to the FormCut
editor, formrec_delete removes it (ask the person first). The feature tools (editing, transcripts,
sharing, comments, folders and more) take the same recording id.

Consent: a tool that changes something waits while FormREC asks the person in its window (Allow
once, Always for that tool, Deny; up to 90 seconds; the arguments you sent are shown), unless they
set Preferences, Agents, Outside agents to Allowed or chose Always for that tool. With no window
open, the call is refused. Tools that only read are never asked about. A refusal
says why and what to do next: do not retry a declined call.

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

Code anchors (optional, only with a codebase): {path (relative to codebase.root), line?, endLine?,
symbol?, note?}. With a symbol and no line, formrec finds the definition. Anchors outside the root
are refused. Without a codebase a step simply has no "code"; that is normal for a website.

The full format follows (the same text formrec_walkthrough_format returns):

${WALKTHROUGH_FORMAT}

Studio takes and guests are made in the FormREC window (Record): any screen, window or app,
camera and microphone is its own track, guests on the same network join with a six-digit code and
record themselves. formrec_list and formrec_get return those recordings too (source "person", with
a track per source).

Everything a person can do in the window, you can do too, when a FormREC window is open:
formrec_window_commands lists its commands (pages with nav.go, the menus, the studio's
studio.start, studio.stop and the rest, drawing tools, player.seek and player.panel, the library
card and player menus with recording.action, Preferences with settings.open, prefs.get, prefs.set,
and any control of any section with settings.controls and settings.set; any other control of the
open page, such as the studio's devices and Live panel, with view.controls and view.set),
compactly, with each one's args and risk; pass id to see one in full. Run one with
formrec_window_command_run; the window shows the result at once. A command whose risk is
destructive, external or privacy (deleting, publishing, the camera, microphone or screen) asks the
person in the window every time. Prefer the engine tools for data (they work without a window) and
the window commands to show the person something or do what only the window does (studio takes).
Changes you make with the engine tools also show in the open window at once.

Long work: formrec_job_start runs any tool (formrec_record, formrec_export, formrec_transcribe,
formrec_make_clips...) in the background and answers with a jobId; poll formrec_job_status until
its state is done, failed or cancelled, or stop it with formrec_job_cancel.

${demosGuide()}`
