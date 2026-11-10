# Parity: documents (recordings as documents)

Feature module `documents`: `src/features/documents/` (server, MCP), `web/src/features/documents.ts` (client),
`web/styles/documents.css`, the File menu items in `web/index.html` (a `hook:` commit). Tests:
`tests/documents-zip.test.ts`, `tests/documents-package.test.ts`, `tests/documents-deeplink.test.ts`,
`tests/documents-routes.test.ts`, `tests/documents-e2e.test.ts` (Chromium, layout shift at 4x CPU throttling).

| Row | Family feature | What FormRec does | Where | Verified by |
| --- | --- | --- | --- | --- |
| P-01 | A recording as one portable file (FormCut `.fc`) | `.frec` package: a zip, `manifest.json` first (`format: "formrec-recording"`, `version: 1`, `app`, `id`, `title`, `createdAt`, `exportedAt`, `files` with every file's name and size), then `recording.json`, then every file of the folder a fixed rule allows (core media and captions, `<feature>.json` sidecars, the files features declare for the media route). Media stored, text deflated. Import: names checked against the same rule and a flat-name rule, entry count, entry size and total size capped, zip-slip, absolute and backslash paths, symlinks, folders, encryption, zip64 and duplicate names refused, inflated bytes counted (a lying size cannot inflate past it), CRC checked, files written O_EXCL into a staging folder that becomes the recording with one rename under a fresh id; the manifest must list exactly the files present; `recording.json` parsed with `RecordingSchema`; the codebase root dropped, commit and repo link kept. Exports (`documents-export-*`) and `session.json` are left out. Zip reader and writer in-tree, `node:zlib` only. | `src/features/documents/zip.ts`, `package.ts`; `GET /api/documents/package/:id`, `POST /api/documents/import`; MCP `formrec_package_export`, `formrec_import`; File > Export as FormRec Package... `[data-documents-cmd="documents-export-package"]`, More > Export as FormRec Package `[data-recording-action="documents-package"]`, Export dialog `[data-documents-package]` | `documents-zip.test.ts` (writer read back by the reader and by `unzip -t`; zip-slip, absolute, backslash, symlink, folder, huge, too many, duplicate, encrypted, deflate bomb, bad CRC, not a zip); `documents-package.test.ts` (round trip into new ids twice, original untouched, 0600/0700, staging cleaned; every refusal; bomb leaves nothing; adopt never lands on an existing recording); `documents-routes.test.ts` (download, re-open by path); `documents-e2e.test.ts` (File > Open with a `.frec`) |
| P-02 | Open from disk and the file association | File > Open... (Ctrl/Cmd O) picks a `.frec` or a video and posts it to `POST /api/documents/import`; dropping a `.frec` or video anywhere on the window does the same (a fixed drop sheet, hidden until a drag); `POST /api/documents/open {path}` opens a file on this computer by path for the desktop shell's file association and `formrec://open?file=`. Files are recognised by their first bytes, never their names. The association data for the shell is below. | `web/src/features/documents.ts` (`openUpload`, picker `[data-documents-picker]`, sheet `[data-documents-sheet]`); `src/features/documents/service.ts` (`sniff`, `openFile`, `checkOpenPath`) | `documents-e2e.test.ts` (File > Open with the file chooser, drag and drop, screenshot `documents-drop-sheet.png`); `documents-routes.test.ts` (open by path; relative, `/etc/passwd`, missing and non-media refused) |
| P-03 | Recent list | `<data>/documents/recent.json` (20 entries: id, openedAt, the file it came from). Opening a recording in the player, importing, File > Open and `formrec_open` put it first. File > Open Recent lists the last ten that still exist (filled while the menu is closed, so an open menu never changes), with Clear Recent. The recent list also answers whether the source file is still there. | `GET/POST/DELETE /api/documents/recent`; `[data-documents-recent]`, `[data-documents-recent-item]`; MCP `formrec_recent`, `formrec_open` | `documents-routes.test.ts` (order, path and fileExists, touch, 404 for unknown ids, drop one); `documents-e2e.test.ts` (screenshots `documents-file-menu.png`, `documents-home-file-menu.png`) |
| P-08 | Export a playable MP4 and audio | Export dialog (player Export button, More > Export..., Ctrl/Cmd E): MP4 (H.264, AAC), WebM (VP9, Opus), M4A, WAV; for studio takes a layout (camera in a corner, screen, camera, side by side) composed from the tracks at their `offsetMs` over a 1280x720 canvas, microphones delayed and mixed; captions none, as an `.srt` beside it, or burnt in (`subtitles=captions.vtt`, FFmpeg run in the recording's folder so no path is escaped). A job with progress from FFmpeg's `-progress`; the file stays in the recording's folder as `documents-export-<8 hex>.<ext>` and downloads through the media route. Without FFmpeg the dialog says what to install and the package still works. FFmpeg is used only when present (`FORMREC_FFMPEG` or the PATH), inputs only local files (`-protocol_whitelist file`). | `src/features/documents/media.ts` (`exportPlan`, `runFfmpeg`, `chaptersSrt`), `service.ts` (`startExport`); `POST /api/documents/export/:id`, `GET /api/documents/jobs/:job`, `GET /api/documents/exports/:id`; MCP `formrec_export`; `[data-documents-export]`, `[data-documents-dialog="export"]` | `documents-routes.test.ts` (MP4 with sidecar captions through the job route; a studio take with screen, camera bubble, two microphones and burnt captions checked by ffprobe as 1280x720 with audio; the composed graph's offsets); `documents-e2e.test.ts` (export from the dialog, screenshot `documents-export-done.png`) |
| P-10 | Deep links | One pure parser, `parseDeepLink`, for `formrec://open?file=<absolute path>`, `formrec://record?mode=screen|camera|audio`, `formrec://f/<id>[?t=<seconds>]`, `formrec://share/<token>`, `formrec://library`, `formrec://home`, `formrec://demo/<id>`; anything else is `{ action: "none", error }`. The server answers it at `GET /api/documents/deeplink?url=`; the page routes a link given to it as `window.dispatchEvent(new CustomEvent('formrec:open-link', { detail: link }))` (routes, or opens the file and shows the new recording). MCP results carry `formrec://f/<id>`. | `src/features/documents/deeplink.ts`; `web/src/features/documents.ts` `openLink` | `documents-deeplink.test.ts` (every form, Windows and POSIX paths, and 15 malformed or hostile links); `documents-routes.test.ts` (the route) |
| P-11 | Posters for library cards | `documents-poster.png` (640 wide) made by FFmpeg from the main picture (else the host's screen, else a camera) on every save, never failing a save; `POST /api/documents/poster/:id` makes one on demand; served by the media route; carried in packages. | `src/features/documents/media.ts` `makePoster`, `index.ts` `start` | `documents-routes.test.ts` (made after an import, served as image/png) |
| P-12 | Import plain media | A WebM or MP4/MOV (by content) becomes a `source: "person"`, `mode: "screen"` recording with no chapters: WebM made seekable with FFmpeg when present, MP4 kept as `documents-video.mp4`, the length read by FFmpeg, the title from the file name. Through File > Open, drag and drop, `POST /api/documents/import`, `POST /api/documents/open`, `formrec_import`. | `src/features/documents/service.ts` `importVideo` | `documents-routes.test.ts`, `documents-e2e.test.ts` (dropped clip opens in the player) |
| P-05 (title only, as briefed) | Rename | `PATCH /api/documents/recordings/:id {title}` through `Library.save`; the folder id stays. Rename dialog from the player's More menu. Summary editing is left to the edit feature. | `service.ts` `renameRecording`; `[data-recording-action="documents-rename"]`, `[data-documents-dialog="rename"]` | `documents-routes.test.ts`; `documents-e2e.test.ts` (screenshot `documents-rename.png`, id unchanged) |
| P-07 (as briefed) | Reveal in Finder / Explorer | `POST /api/documents/reveal/:id` runs `open -R <folder>/recording.json` (macOS), `explorer.exe /select,<...>` (Windows) or `xdg-open <folder>` (Linux), detached, from loopback peers only; `FORMREC_REVEAL=off` answers with the command without running it. More > Show in Finder/Explorer/Files. | `service.ts` `revealCommand`, `reveal`; `[data-recording-action="documents-reveal"]` | `documents-routes.test.ts` (command per platform, the route, 404) |

Layout shift (Chromium `layout-shift` observer, 4x CPU throttling, cold load): player 0, Home 0 (`documents-e2e.test.ts`).

## Files contract

A recording is the folder `<data>/recordings/<id>/` (0700, files 0600): `recording.json`, its picture
(`video.webm`, `documents-video.mp4` or `track-*.webm`), `captions.vtt`, `chapters.vtt`, `walkthrough.json` for agent
recordings, one `<feature>.json` per feature, and the files features declare. The `.frec` package is that folder as
one file, as described in P-01. The id is the handle links and agents use; a rename changes only the title.

## For the desktop agent (src-tauri)

- File association in `tauri.conf.json` `bundle.fileAssociations`:
  `{ "ext": ["frec"], "name": "FormRec Recording", "description": "A FormRec recording package", "role": "Editor", "mimeType": "application/x-formrec", "rank": "Owner" }`;
  optionally a second entry for `["webm", "mp4", "mov"]` with `role: "Viewer"`, `rank: "Alternate"`. Icon: the
  document icon can reuse `src-tauri/icons/icon.icns` / `icon.ico` (no separate document icon was made). On macOS
  `exportedType` UTI `ai.nodemode.formrec.recording` conforming to `public.zip-archive`, `public.data`.
- Linux: a shared-mime-info file `ai.nodemode.formrec.xml` with `<mime-type type="application/x-formrec">`,
  `<glob pattern="*.frec"/>`, `<sub-class-of type="application/zip"/>`, and `MimeType=application/x-formrec;x-scheme-handler/formrec;`
  in the `.desktop` file.
- Deep links: `plugins.deep-link.desktop.schemes: ["formrec"]` with `tauri-plugin-deep-link` and the single-instance
  plugin's `deep-link` feature. Every path from launch argv, single-instance argv and `RunEvent::Opened`, and every
  `formrec://` URL, queued until the server's ready line, then:
  - a file path: `POST /api/documents/open { "path": "<absolute path>" }` with the bearer token; on 201 set the window
    to `#/f/<recording.id>`; on 400 show the `error` text;
  - a `formrec://` URL: either `GET /api/documents/deeplink?url=<encoded>` and act on `{ action: "route", hash }` or
    `{ action: "open", file }`, or simply evaluate
    `window.dispatchEvent(new CustomEvent('formrec:open-link', { detail: url }))` in the page, which does both.
- Native menu items run the page's commands by id with `formrec:command`: `documents-open` (Open..., CmdOrCtrl+O),
  `documents-export-package`, `documents-export` (CmdOrCtrl+E), `documents-reveal`, `documents-rename`,
  `documents-clear-recent`. Open Recent for the native menu: `GET /api/documents/recent` (`items[].id`, `title`,
  `exists`), each item routing to `#/f/<id>`.

## Not done here

- FormEncoder hand-off for export (P-08 names it first): FormRec exports with FFmpeg only.
- Home's Recent section still lists the newest recordings (`web/src/home.ts` is not this feature's file); the File
  menu and `formrec_recent` carry the recently opened list. Library and Home cards do not show `documents-poster.png`
  yet: the markup is `h('img', { src: api.media(id, 'documents-poster.png'), width: '640', height: '360', alt: '', loading: 'lazy' })`
  in a 16:9 box, falling back to the card's text when the request fails.
- The walkthrough runner's first screenshot as a poster without FFmpeg (P-11) is not built.
- README "Files" and the skills' concepts pages are not edited (not this feature's files); the contract is above.
- `catalog.project_extensions: [".frec"]` in formcompiler `apps/formrec.json` is cross-repo.
