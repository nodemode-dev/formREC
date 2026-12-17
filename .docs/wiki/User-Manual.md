# User Manual

This is the FormREC user manual: what the app does and how to use it, written for the person recording rather than for a developer. FormREC records your screen, cameras and microphones, each on its own track; lets guests on the same Wi-Fi record themselves; lets an agent record a walkthrough of a website with no person; and then edits, transcribes, shares and files the result. It runs as a desktop app on macOS, Windows and Linux, in a browser from a checkout, and (in testing) on Android.

FormREC has no separate manual file; these pages are its manual, checked against the menus, sidebar, Studio tools, player panels and Preferences in the code of v0.15.1. The README's feature list and `docs/` hold more detail on each capability.

## The window

| Part | What it is |
| --- | --- |
| Title bar | the menu bar (FormREC, File, Edit, View, Window, Help), the title of the open view, and on Linux and Windows the window buttons. On macOS the menus are in the menu bar at the top of the screen instead |
| Sidebar | the views, Share and follow, Record, and Learn (below); Settings and About at its foot |
| Main area | the open view: Home, the Library, the Studio, a recording's player, or a feature's own view |
| Agent dock | at the foot of the window: terminals for agent programs and the Ask your recordings chat (View, Agent Dock, Ctrl+J) |
| Status bar | the view's name and what is going on |

## The sidebar

| Group | Entries |
| --- | --- |
| (top) | Home, Library (with a count), Studio |
| Share and follow | Shared, Notifications (with a count), Insights, Meetings, Ask your recordings |
| Record | Screen, Camera, Audio only (each opens the Studio in that mode) |
| Learn | the five demos: A FormVis tour, A FormPortal tour, A tour of FormREC, A take with a guest, A podcast episode |
| (foot) | Settings, About |

## The menus

These rows are the `MENUS` list in `web/src/menus.ts`; the in-window bar and the macOS menu bar are both drawn from it.

| Menu | Rows |
| --- | --- |
| FormREC | About FormREC, Preferences... (Ctrl+,), Connect an Agent... |
| File | New Recording (Ctrl+N), New Screen Recording (Ctrl+Shift+N), New Camera Recording, New Audio Recording, Open... (Ctrl+O), Open Recent, Open the Library, Export as FormREC Package... (desktop and browser, with a recording open), Save to This Device... (Android, with a recording open), Preferences... |
| Edit | Undo (Ctrl+Z), Redo (Ctrl+Shift+Z), Cut, Copy, Paste, Select All (for the text field you are in) |
| View | Home (Ctrl+Shift+1), Library (Ctrl+L), Studio, Zoom In (Ctrl+=), Zoom Out (Ctrl+-), Actual Size (Ctrl+0), Theme (Match the System, Dark, Light, then the family themes), Agent Dock (Ctrl+J), Reload (Ctrl+R, desktop app only) |
| Window | Minimise and Maximise or Restore (with FormREC's own titlebar), Full Screen (F11), Agent Dock (Ctrl+J), Home, Close Window (with FormREC's own titlebar) |
| Help | the five demos, Connect an Agent over MCP, FormREC on GitHub, Install the Recorder Browser... (desktop app), About FormREC |

On macOS, FormREC hands this list to the system menu bar without its Edit and Window menus, which macOS supplies itself. On a Mac read Cmd for Ctrl.

## Pages of this manual

- [[Manual-Home-and-Library]]: Home, the Library and organising recordings
- [[Manual-Studio]]: recording a take, every Studio tool, guests, scripts, slides, going live
- [[Manual-Player-and-Editing]]: watching, the player's panels, a recording's menu, editing and exporting
- [[Manual-Transcripts-and-AI]]: transcripts, captions, AI outputs, Ask, providers, voice-over
- [[Manual-Sharing-and-Teams]]: share links, public links, comments, insights, meetings, people
- [[Manual-Walkthroughs-and-Agents]]: agent-made recordings, interactive demos, variants, the agent dock
- [[Manual-Files-and-Export]]: where recordings live, packages, imports and export formats
- [[Manual-Settings]]: every Preferences section
- [[Manual-Keyboard-Shortcuts]]: every shortcut
- [[Manual-Desktop-App]]: what the desktop app adds
- [[Manual-Android-and-Touch]]: FormREC on Android

## Common tasks

**Record your screen with your camera**
1. File, New Recording (Ctrl+N), or the sidebar's Studio.
2. Pick the layout Screen+cam, choose the screen, window or tab, and your camera and microphone in Source.
3. Press Record (Alt+Shift+L). Press M to drop a chapter mark at each step.
4. Stop (Alt+Shift+S). The recording opens in the player; it is already in the Library.

**Share it**
1. In the player, the recording's menu, Share.
2. Copy the link. It works on this network; with a relay or a tunnel set up ([[Manual-Sharing-and-Teams]]) the public link comes first.

**Get a transcript and captions**
1. In the player, the Transcript panel, Transcribe (local, with whisper.cpp; about 80 languages).
2. Turn Captions on in the same panel; style or translate them there.

**Trim the start and end**
1. The recording's menu, Edit.
2. Select the part to keep and press Keep (trim), or select a part and Delete it. Each change becomes a version.
3. Versions lists them; Revert to original puts the recording back as recorded.

**Send it to FormCut**
In the player, Open in FormCut places every track on its own FormCut timeline track at the right offset.

## The desktop app and the browser

| | Desktop app | Browser (from a checkout) |
| --- | --- | --- |
| Starting | the app starts its own server on 127.0.0.1 and shows the window when the page is ready | `./formrec` starts the server on 127.0.0.1:8770 and opens the page |
| Floating controls | camera bubble, controls and drawing float over every app; tray Quick Record; system-wide shortcuts ([[Manual-Desktop-App]]) | inside the page only |
| Menus | macOS: the system menu bar. Windows and Linux: FormREC's own titlebar | in the page |
| Agent walkthroughs | Help, Install the Recorder Browser downloads Playwright's Chromium once | `./formrec_oc_install` installs it |

## When something goes wrong

- A walkthrough will not record: the recorder browser is missing. Help, Install the Recorder Browser... (desktop), or `npx playwright install chromium` in a checkout.
- MP4 export or seek indexes are missing: FFmpeg is not installed. It is optional, and adds MP4 export, GIFs and share renditions.
- An agent's change never happens: it is waiting for you in the window, or the window is closed ([[Manual-Walkthroughs-and-Agents]]).

More, for developers, on [[Troubleshooting]].
