# The Player and Editing

Every recording opens in FormREC's player: the picture with its tracks, a control bar with chapter marks, and panels beside it. A recording's menu holds what you can do with it, from Share to Move to Trash. The editor cuts, trims and dresses a recording and keeps every change as a version.

## The player

| Part | What it does |
| --- | --- |
| The picture | the main track, with the camera bubble, captions, keystrokes, drawings and zoom drawn over it |
| Control bar | Play and Pause, the seek bar with chapter marks, Volume, Playback speed (0.5x to 2.5x), captions, theatre, picture in picture, full screen |
| Tracks | every source of the take on its own row |
| Open in FormCut | places every track on its own FormCut timeline track at the right offset (FormCut must be running; if not, FormREC says where FormPortal installed it) |
| Panels | the tabs beside the picture (below) |

### Player keys

| Key | Does |
| --- | --- |
| K or Space | play or pause |
| J or Left, L or Right | back, forward |
| , and . | a frame back, a frame forward |
| Up, Down | louder, quieter |
| < and > | slower, faster |
| F | full screen |
| M | mute |
| C | captions on or off |
| T | theatre |
| P | picture in picture |

The same keys work on the share page.

### The panels

| Panel | What it is for |
| --- | --- |
| Transcript | the words with their times, search, Transcribe, the Captions switch, caption style and language ([[Manual-Transcripts-and-AI]]) |
| Comments | timestamped comments with threads, mentions, reactions and resolving |
| Tasks, Buttons | tasks from the recording; call-to-action buttons viewers see |
| Insights | views, completion, the heatmap, CSV ([[Manual-Sharing-and-Teams]]) |
| Demo insights | for an interactive demo: where viewers stop and what moved them on |
| AI | titles, summaries, chapters, tasks, messages, guides, prompts for coding agents |
| Ask your recordings | questions answered from your recordings, with timestamped citations |
| Voice-over | a synthesised voice for each chapter's text, made and heard one line at a time |
| Keys | keystrokes on screen (shortcuts and named keys, never what was typed) |
| Zoom | automatic zoom suggestions from clicks and typing; preview and apply |
| Privacy | finds secrets in the transcript, captions and AI outputs and removes them; with Tesseract, suggests blurs on frames |
| Bug report | console messages and failed requests a browser-extension take recorded |
| Freshness | for an agent walkthrough: whether the site still matches each step |
| Variants | the recordings made from one walkthrough with different values |
| Capture | for a studio take: the preset, what the browser applied to each track, the size asked for and delivered, the clips with their times, every file of the take labelled with what it holds, and Export with sound (the camera or screen with the microphone in one MP4) |
| Settings | this recording's own settings, saved for this recording only |

## A recording's menu

| Row | Does |
| --- | --- |
| Share | the share dialog: link, privacy, expiry, downloads ([[Manual-Sharing-and-Teams]]) |
| Edit | the editor (below) |
| Duplicate | a copy you can change separately |
| Export... | MP4, WebM, GIF, M4A or WAV, with Export options (captions burnt in, the bubble, the drawings) |
| Guide... | a picture guide of every step: a web page, Markdown with images, a PDF, a form.md page or a Confluence page |
| Rename... | a new title or summary |
| Add the AI overlays to the video, Create the AI Jira updates, AI avatar on or off, Frames for Figma (PNG) | AI and integration outputs |
| Short clips | 9:16, 1:1 or 16:9 clips of 15 to 60 seconds with word-timed captions |
| Interactive demo | a click-through demo from the recording ([[Manual-Walkthroughs-and-Agents]]) |
| Restore trimmed footage | brings back what a rewind or trim took off |
| Phone layout | how the recording looks on a phone |
| Move to Trash | restorable from Library, Trash |

## The editor

Open it from the recording's menu, Edit.

| Tool | What it does |
| --- | --- |
| Select a range, Keep, Delete, Split | keep only the selection (trim), delete it, or split at the playhead; Trim the start and Trim the end do the ends |
| Undo, Versions, Revert to original | every change is a version; go back to any of them or to the recording as recorded |
| Clips, Add | stitch other clips in |
| Find fillers, Find pauses, Cut checked, Cut selected words, Clean up | edit by the transcript: remove filler words, silences, or words you select |
| Fix a mistake with text to speech, Replace with speech | a synthesised voice says a corrected line |
| Music, Frame | background music; a frame around the picture |
| GIF preview, Make GIF | a short GIF for email |
| Exports, Export | the edited take as a file |
| Send to, Open in FormCut | hand the edit to FormCut (FormEncoder and FormWav are hand-offs too) |

Drawings, text, arrows, boxes, blur and zoom are added from the player's annotation tools ("Add text, arrows, boxes, blur and zoom").

## Steps: cut out a mistake

1. Edit. Play to the mistake and drag over it on the timeline.
2. Delete. The edit plays without it.
3. Export, or close; the recording now plays the edit, and Versions keeps the original.

## Related

[[User-Manual]] · [[Manual-Transcripts-and-AI]] · [[Manual-Files-and-Export]]
