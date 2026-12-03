# Demos

Each folder is a finished recording that ships with FormREC and opens in the player under a Demo bar, from Home (Demos), the sidebar (Learn) or Help > Demo; a demo is never added to the library. The media are committed here, at the sizes the player needs (a screen track is 1280x720 VP9, a camera 640x360, a microphone Opus), and `scripts/copy-web.mjs` copies every folder but `sources/` into the build.

| Folder | Made by |
|---|---|
| `formvis-walkthrough/` | `scripts/make-walkthrough-demos.mjs` from FormVis's video on formai.tools |
| `formportal-walkthrough/` | `scripts/make-walkthrough-demos.mjs` from FormPortal's video on formai.tools |
| `self-tour/`, `studio-guest/` | `scripts/make-demos.mjs` |
| `podcast-episode/` | `scripts/make-podcast-demo.mjs` |

A demo is listed in `web/src/demos.ts`, `src/mcp/demos.ts`, `src/server/http.ts` `DEMO_IDS`, the sidebar's Learn rows in `web/index.html` and `DEMO_LABELS` in `web/src/menus.ts`; `tests/demos.test.ts` holds them together.

## The FormVis and FormPortal walkthroughs

`npm run build && node scripts/make-walkthrough-demos.mjs` remakes both (`formvis-walkthrough` or `formportal-walkthrough` as an argument makes one). It needs ffmpeg with libvpx and libopus, and the built-in voice (Kokoro, set up in Settings, Voice, or by the script on first run).

By default the picture is the app's promo from formai.tools, downloaded once from media.formai.studio into `demos/sources/.promo/` and accepted only with the SHA-256 pinned in the script. It is narrated by the built-in voice (Juno, `af_heart`), a line per chapter, with the promo's own sound on a quieter track of its own.

### Using the real walkthrough videos

Drop the walkthrough video at the path below and run the script again. The next build uses it in place of the promo, with no code change.

| Demo | Drop-in path | Video |
|---|---|---|
| `formvis-walkthrough` | `demos/sources/formvis-walkthrough.mp4` | https://www.youtube.com/watch?v=sKF7V_SQoF0 (FormVis Walkthrough: Relight, Fill, Pen Brush, Liquify, Timeline, Agents) |
| `formportal-walkthrough` | `demos/sources/formportal-walkthrough.mp4` | https://www.youtube.com/watch?v=dlIOEhXRbxE (FormPortal Walkthrough: Installer for Form Apps) |

`demos/sources/` is in `.gitignore`: the source videos are never committed, only the demo made from them.

On your own Mac, from the checkout:

```sh
yt-dlp -f "bv*[height<=1080][ext=mp4]+ba[ext=m4a]" --merge-output-format mp4 -o demos/sources/formvis-walkthrough.mp4 https://www.youtube.com/watch?v=sKF7V_SQoF0
yt-dlp -f "bv*[height<=1080][ext=mp4]+ba[ext=m4a]" --merge-output-format mp4 -o demos/sources/formportal-walkthrough.mp4 https://www.youtube.com/watch?v=dlIOEhXRbxE
npm run build && node scripts/make-walkthrough-demos.mjs
```

A video you already have is one command: `node scripts/make-walkthrough-demos.mjs --use formvis-walkthrough=/path/to/video.mp4` copies it to the drop-in path and makes that demo.

With a dropped-in video:
- Its own sound is the narration track, and no voice-over is spoken over it.
- Chapters come from `demos/sources/<id>.json` (`{ "chapters": [{ "id": "relight", "title": "Relight", "at": 12.5 }] }`, seconds), else from the chapters in yt-dlp's info file `demos/sources/<id>.info.json`, else from the walkthrough's named sections spread over the video and moved to the nearest cut. Add `--write-info-json` to the yt-dlp line to get the info file. Without a sidecar or chapters in the info file, check the times.
- Captions come from `demos/sources/<id>.en.vtt` or `<id>.vtt` when present. Add `--write-subs --write-auto-subs --sub-langs en --sub-format vtt` to the yt-dlp line to get them. Without captions the Transcript tab says the demo has none.
- The comments keep their chapter when the chapter has the same id.

Commit the remade `demos/<id>/` files and check the sizes: the screen track grows with the video's length.
