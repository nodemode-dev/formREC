# Parity: meetings

Loom AI for Meetings sends a bot into Zoom, Meet and Teams calls and writes a recap. FormRec does it on the person's own
computer: a Meetings view over their calendars, a notetaker built on the headless runner, native capture with a consent
step, and the recap as a document. Code is in `src/features/meetings/` (server), `web/src/features/meetings.ts`,
`web/src/meetings-*.ts` (client) and `web/styles/meetings.css`. Tests: `tests/meetings-units.test.ts`,
`tests/meetings-calendars.test.ts` (Google and Graph against a local fake that checks the documented requests),
`tests/meetings-notetaker.test.ts` (a local fake meeting page, real Chromium and FFmpeg), `tests/meetings-web.test.ts`,
`tests/meetings-e2e.test.ts` (Chromium, layout shift 0).

| row | Loom feature | what FormRec does | where | verified by |
|---|---|---|---|---|
| R1-46 | Meeting recording (Notetaker bot), auto-record all / internal / internal without 1:1s / manual, admins can disable | "Send FormRec Notetaker" joins a link as the guest "FormRec Notetaker (recording)" in a Playwright browser on this computer (headless or headed), waits to be admitted, posts the consent message in the chat, records picture (the runner's screencast) and sound, and leaves when the meeting ends, when alone, at its longest stay, or when stopped. The four rules are in Settings, Meetings and on the view; a switch on a meeting beats the rule. The workspace policy `notetaker` lets an admin turn it off. Failures are plain ("the host must admit the notetaker"). | `notetaker.ts`, `joiners.ts`, `audio.ts`, `rules.ts`, `runs.ts`, `POST /api/meetings/notetaker`, policy in `workspace/policy.ts` | notetaker test (join, lobby, chat, sound, leave, alone, stop, policy); units (rules over sample events) |
| R1-47 | Desktop Meetings tab: today and 30 days, per-meeting toggle, paste a link | `#/meetings`: Today, Coming up and Last 30 days from every connected calendar, a record switch per meeting, Join, Notetaker, Record on this computer, and a paste-a-link box. | `web/src/meetings-view.ts`, `GET /api/meetings`, `PUT /api/meetings/meeting/:id` | e2e "lists today and the last 30 days ..." (CLS 0); integrations-e2e still passes |
| R4-75 | Calendar notetaker (Google, Outlook) | The iCalendar link (integrations), Google Calendar API and Microsoft Graph with OAuth 2.0 PKCE through a loopback redirect and the owner's own OAuth client. Marked meetings can be joined by the notetaker by itself when Settings turns that on. | `calendars.ts`, `oauth.ts`, `index.ts` `autoTick` | calendars test (authorization request, token exchange, refresh, events.list and calendarView shapes, paging) |
| R2-44 | AI meeting notes and recaps | After a meeting the ai feature makes the summary, the action items and the meeting notes; they are written as `meeting-recap.md` next to the recording (attendees, recap, highlights with times, action items) and can be emailed to the attendees through `src/mail` when it is set up. | `recap.ts`, `POST /api/meetings/recordings/:id/recap` and `/email`, MCP `formrec_meeting_recap` | notetaker test (recap file, email through the seam); units (document, mail seam) |
| R4-55 | Zoom cloud recording import | Unchanged here: the library's folder import. A meeting FormRec records itself arrives in the library already, with its recap. | `library/transfer.ts` | library-routes "imports a folder once" |

Not like Loom: there is no cloud bot, so the notetaker only joins what a guest can join (a meeting that needs a sign-in
or a verification code is reported, never automated). Consent is the person's: a notice before recording, a message for
the chat, and a Recording indicator that stays on screen while FormRec records.
