/**
 * The walkthrough format, written for agents. The agents feature's formrec_guide includes WALKTHROUGH_FORMAT (it
 * replaces the old format section of src/mcp/guide.ts), and formrec_walkthrough_format returns it on its own.
 * Keep it in step with src/model/walkthrough.ts: tests/walkthrough-format.test.ts parses every example in it.
 */
import {
  ACTION_TIMEOUT_MS,
  CURSOR_MS,
  RUN_DEADLINE_MS,
  SETTLE_MS,
  TYPING_DELAY_MS,
  WAIT_FOR_TIMEOUT_MS,
} from './headless.js'
import { MIN_HOLD_MS, WORDS_PER_MINUTE } from './locate.js'
import { INSPECT_MAX_ELEMENTS } from './inspect.js'

/** The examples the doc shows, as values, so a test can parse them. */
export const FORMAT_EXAMPLES = {
  publicSite: {
    formrec: 1,
    title: 'Search Wikipedia',
    goal: 'Show how to find the article about Ada Lovelace on Wikipedia',
    baseUrl: 'https://en.wikipedia.org',
    steps: [
      { id: 'home', title: 'Wikipedia', say: 'We start on the English Wikipedia main page.', action: { kind: 'goto', url: '/wiki/Main_Page' } },
      { id: 'type', title: 'Search', say: 'Type a name into the search box.', action: { kind: 'fill', target: { role: 'searchbox', name: 'Search Wikipedia' }, value: 'Ada Lovelace' } },
      { id: 'go', title: 'Open the article', say: 'Enter opens the article.', action: { kind: 'press', key: 'Enter' } },
      { id: 'loaded', title: 'The article', say: 'Here it is.', action: { kind: 'waitFor', text: 'Ada Lovelace', networkIdle: true } },
    ],
  },
  signedIn: {
    formrec: 1,
    title: 'The notifications page, signed in',
    baseUrl: 'https://github.com',
    auth: { state: 'github' },
    page: { colorScheme: 'dark', deviceScaleFactor: 2 },
    steps: [{ id: 'open', title: 'Notifications', say: 'Signed in, notifications are one click away.', action: { kind: 'goto', url: '/notifications' } }],
  },
  typedSecret: {
    formrec: 1,
    title: 'Sign in with a typed password',
    baseUrl: 'https://the-internet.herokuapp.com',
    steps: [
      { id: 'open', title: 'The form', action: { kind: 'goto', url: '/login' } },
      { id: 'user', title: 'User name', action: { kind: 'fill', target: { label: 'Username' }, value: 'tomsmith' } },
      { id: 'pass', title: 'Password', say: 'The password is typed from a secret and shows as dots.', action: { kind: 'fill', target: { label: 'Password' }, secret: 'THE_INTERNET_PASSWORD' } },
      { id: 'login', title: 'Sign in', action: { kind: 'click', target: { role: 'button', name: 'Login' } } },
    ],
  },
  variants: {
    formrec: 1,
    title: 'Welcome {{customer}}',
    baseUrl: 'https://example.com',
    variables: [{ name: 'customer', default: 'Ada', description: 'who the tour is for' }, { name: 'plan', default: 'Team', private: false }],
    steps: [
      { id: 'open', title: 'Hello {{customer}}', say: 'This tour is for {{customer}}.', action: { kind: 'goto', url: '/plans' } },
      { id: 'pick', title: 'Pick {{plan}}', action: { kind: 'fill', target: { label: 'Plan' }, value: '{{plan}}' } },
    ],
  },
} as const

export const WALKTHROUGH_FORMAT = `Walkthroughs of any website

formrec records a walkthrough of ANY http(s) site: your own app with its code (add "codebase" and code anchors),
or an ordinary public site with no code at all (leave "codebase" out; that is a normal walkthrough, not an error).

From a plain-language goal ("show how to search Wikipedia for Ada Lovelace"):
1. formrec_inspect_page {url} opens the page headless and lists what can be acted on, each with a ready "target".
   Pass the same "page" and "auth" you will record with. Up to ${INSPECT_MAX_ELEMENTS} elements and the headings.
2. Write the steps from the goal: one idea per step, a short "say" each, the "goal" field set to the request.
3. formrec_validate, then formrec_record. Read "failedSteps"; a failed step keeps its chapter and the error.
4. If a page changes after an action, inspect it again (formrec_inspect_page on the new address) before the next step.

Top level (all optional except formrec, title, steps):
  "goal": "the plain-language request",          "summary": "what the viewer learns"
  "baseUrl": "https://site", relative goto urls resolve against it; http and https only
  "viewport": {"width": 320..3840, "height": 240..2160}            (default 1280x800)
  "page": {"device": "iPhone 15" | "Pixel 7" | "iPad Mini" | any Playwright device name,
           "deviceScaleFactor": 1..3 (2 = sharp, 2x video), "colorScheme": "light"|"dark"|"no-preference",
           "reducedMotion": "reduce"|"no-preference", "locale": "fr-FR", "timezoneId": "Europe/Paris",
           "isMobile", "hasTouch", "userAgent", "followNewTabs": true, "bypassCSP": true}
  "auth": {"state": "NAME",                      a signed-in state the PERSON saved with formrec login <url> --name NAME
           "headers": {"Authorization": {"secret": "API_TOKEN"}},   sent to baseUrl's origin only
           "basic": {"username": "me", "password": {"secret": "SITE_PASSWORD"}},   baseUrl's origin only
           "cookies": [{"name": "session", "value": {"secret": "SESSION"}, "url": "https://site"}]}
  "pace": {"wordsPerMinute": ${WORDS_PER_MINUTE}, "minHoldMs": ${MIN_HOLD_MS}, "typingDelayMs": ${TYPING_DELAY_MS} (slow-motion typing: 120),
           "cursorMs": ${CURSOR_MS}, "settleMs": ${SETTLE_MS}}
  "capture": {"quality": "high"|"standard", "fps": 5..60}   high (the default when FFmpeg is present): the page's
           own frames at device pixels, VP9; standard: Playwright's video (smaller, softer)
  "codebase": {"root": "/abs/repo", "repoUrl": "https://github.com/o/r"}   only for your own app

Secrets: never put a password, token or cookie value in a walkthrough. Name it: {"secret": "NAME"}. The value comes
from the environment variable FORMREC_SECRET_NAME or the person's <data>/runner/secrets.json (chmod 600). It is
typed behind a mask of dots in the video and replaced by dots in captions, chapters, page addresses, errors and the
saved walkthrough.json. To record signed in without any password, ask the person to run formrec login <url> --name
NAME once (a window opens, they sign in and close it), then use "auth": {"state": "NAME"}. formrec_signed_in_states
lists the names (never the contents).

Redaction: before any frame is captured the recorder covers, with a box, what looks secret on the page: password
fields, fields whose autocomplete is cc-* or one-time-code, and text or field values that look like API keys, tokens,
card numbers (Luhn) or emails, also what appears later or on the next page. Name more places to cover with
"redact": [target, ...] (every match of each target is covered, not only the first). A key typed with a plain "value"
is masked in captions and the saved walkthrough too, but name real secrets with {"secret": "NAME"}.

Variables (one walkthrough, many recordings): declare "variables": [{"name": "customer", "default": "Ada",
"description"?, "private"?: true}] and write {{customer}} in the title, summary, goal, step titles and "say", goto
addresses, typed values (fill value, type text, select choices), waitFor text and addresses, dialog answers and target
text, name, label and placeholder. formrec_record records the defaults. formrec_variants (or formrec variants FILE
--values FILE) records one variant per value set, [{"customer": "Grace"}, ...] or a CSV whose first row names the
variables (an empty cell means the default): at most 50 a call, one after another, each a recording of its own linked
to its source, with its own walkthrough.json. Values are plain text of at most 500 characters: never evaluated, no
control characters, no line break in a title, address or target, a variable cannot stand in a secret or sign-in field,
a relative address that holds a variable stays on baseUrl's site, and every address must be http or https. A private
variable's value is kept out of the variant's variantOf and the progress and results.

Targets: {"role": "button", "name": "Save"} | {"label": "Email"} | {"placeholder": "Search"} | {"testId": "save"}
| {"text": "Sign in"} | {"selector": "css"}; add "exact": true for an exact match, "nth": 2 for the third match.
Prefer role and name, then label, then text; use selectors last (they break when sites change).

Actions ("action" on a step; one per step):
  goto {url} | back | forward | reload
  click {target, button?} | dblclick {target} | hover {target} | drag {target, to}
  fill {target, value} or {target, secret}, clear? (default true) | type {text} (into the focused element)
  press {key: "Enter" | "Control+A" | "Shift+Tab", target?, times?}
  select {target, value | label | values: [...]} | check {target} | uncheck {target}
  upload {target, files: ["report.pdf"]}   names inside the upload folder (FORMREC_UPLOADS, else <data>/runner/uploads);
           the target is the file input or the button that opens the chooser
  scroll {target} (into view) | scroll {by: {y: 600}}
  wait {ms} | waitFor {target?, state?: visible|hidden|attached|detached, text?, url? (substring), networkIdle?, timeoutMs?}
  dialog {response: "accept"|"dismiss", promptText?}   how later alert/confirm/prompt dialogs are answered (default
           dismiss); a dialog's text is shown on screen, since the browser's own dialog is not in the video
  tab {to: "newest"|"previous"|"first"} | tab {url: "part"} | tab {close: true}   a link or popup that opens a new
           tab is followed automatically ("page.followNewTabs": false to stay)
A step without an action can "highlight" a target (a ring, no action). "holdMs" holds a step longer.

Limits: ${RUN_DEADLINE_MS / 60_000} minutes per recording, 200 steps, ${ACTION_TIMEOUT_MS / 1000} s per action, ${WAIT_FOR_TIMEOUT_MS / 1000} s default (60 s most) per wait.
Walkthrough files and code anchors must be inside FORMREC_CODEBASES / --codebase / the folder formrec started in; a
client started from / or the home folder (Claude Desktop) passes the walkthrough inline instead of as a file.
Recording happens in a browser page: an agent cannot record the person's desktop or another app; the person presses
Record in the FormREC window for that.

Example, a public site with no codebase:
${JSON.stringify(FORMAT_EXAMPLES.publicSite, null, 1)}

Example, typing a password from a secret:
${JSON.stringify(FORMAT_EXAMPLES.typedSecret, null, 1)}

Example, signed in with a saved state, dark and sharp:
${JSON.stringify(FORMAT_EXAMPLES.signedIn, null, 1)}
`
