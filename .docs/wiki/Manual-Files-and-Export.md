# Files and Export

Every recording is a folder on this computer: one plain file per track, the chapters, the captions and what each feature adds beside them. You can export a playable file, a one-file FormREC package, a guide, or hand the recording to another Form app.

## Where recordings live

`~/formrec/recordings/<id>/` (or under `FORMREC_DATA` when that is set). Folders are private to you (0700) and files too (0600). Preferences, Library shows the data folder; Library Folder... on Home's Preferences menu changes it.

| File | What it holds |
| --- | --- |
| recording.json | the recording: title, chapters, tracks, anchors |
| track-ID.webm | one per source in a studio take; the camera and screen files are pictures only, with no sound |
| video.webm | the picture of an agent walkthrough |
| master-host-mic.wav | the lossless WAV of a Voice master take |
| captions.vtt, chapters.vtt | captions and chapters |
| session.json | while a take records |
| walkthrough.json | the script of an agent-made recording |

Feature modules add their own files beside these (transcripts, edits, exports). The tracks are plain WebM (or fragmented MP4 from a WebKit recorder): open them in FormCut, or export from FormREC.

## Opening

| What | How |
| --- | --- |
| A FormREC package (.frec) | File, **Open...** (Ctrl+O), double-click it (the desktop app registers .frec files and formrec:// links), or drop it on the window |
| A video (MP4, MOV, WebM, M4V, WMV, AVI) | File, Open..., or Library, **Upload videos** or **Import a folder**, or drop it on the Library |
| A recent recording | File, **Open Recent** (and Clear Recent) |
| Zoom cloud recordings | Preferences, Integrations, the Zoom block |
| Watched folders | Preferences, Trash and imports, Watched folders: new videos in them are imported when FormREC starts and every hour |

## Exporting

| How | What you get |
| --- | --- |
| A recording's menu, **Export...** | MP4 (Download MP4), WebM video..., M4A audio..., WAV audio..., with Export options: the layout, the bubble, burnt-in captions and drawings. MP4 needs FFmpeg |
| File, **Export as FormREC Package...** | the whole recording as one `.frec` file, to open on another computer |
| A recording's menu, **Guide...** | a picture guide as a web page, Markdown with an images folder (zip), a PDF, a form.md page or a Confluence page |
| A recording's menu, Short clips | vertical, square or wide clips, each a recording of its own |
| The editor, Make GIF | a GIF preview for email |
| Interactive demo, Export zip | a click-through demo that works offline |
| Library, Export | many recordings at once |
| Open in FormCut | every track on its own FormCut timeline track (FormCut must be running) |

`FORMREC_FFMPEG` points at an FFmpeg that is not on the PATH. Without FFmpeg, FormREC still records, plays and shares; MP4, GIF and share renditions need it.

## Saving on Android

On Android every save goes through Android's save sheet, ACTION_CREATE_DOCUMENT: File, **Save to This Device...**, any download link in the window, and the editor's MP4 export all open it, so you choose the folder and the name. See [[Manual-Android-and-Touch]].

## Related

[[User-Manual]] · [[Manual-Player-and-Editing]] · [[Manual-Home-and-Library]]
