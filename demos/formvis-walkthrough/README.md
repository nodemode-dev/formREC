# Demo: a FormVis walkthrough, narrated

FormVis, the Form family's image editor, recorded as a FormREC screen take with a narrator. The screen track is FormVis's own video from formai.tools. Juno narrates each tool from a camera bubble over the picture. Her voice and the video's soundtrack are separate microphone tracks, so either can be muted, cut or exported on its own.

Chapters follow what the video shows, at the seconds where each section's heading appears:

- Meet FormVis
- Generative Fill
- Relight
- Remove background
- Your agent finishes it (Claude Code, Codex and Cursor over MCP)
- Free and open source

Captions carry every narrated sentence, and the Transcript tab lists them. The Comments tab holds a few viewer comments at their moments; their times seek the player.

Open it in FormREC from Home (Demos), the sidebar (Learn) or Help > Demo: A FormVis Walkthrough. It opens in the player under a Demo bar and is never added to your library.

Files:
- `recording.json`
- `track-screen.webm` (1280x720 VP9, picture only)
- `track-host-camera.webm` (the narrator's camera)
- `track-host-mic.webm` (the narration)
- `track-soundtrack-mic.webm` (the video's own sound)
- `captions.vtt`, `chapters.vtt`, `comments.json`
- `poster.png` (a frame of the screen)

Remake it with `npm run build && node scripts/make-walkthrough-demos.mjs formvis-walkthrough`. To build it from the full walkthrough video in place of the promo, see [demos/README.md](../README.md).
