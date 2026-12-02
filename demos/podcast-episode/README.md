# Demo: a podcast episode with two speakers

A short episode of an invented show, Small Tracks. Juno hosts and Theo guests; each has a camera and a microphone, and each of the four is its own track, so a cough on one voice can be cut without touching the other. Captions name who speaks, and each part of the episode (welcome, why a track per voice, levels, goodbye) is a chapter.

Open it in FormREC from Home (Demos), the sidebar (Learn) or Help > Demo: A Podcast Episode with Two Speakers. It opens in the player under a Demo bar and is never added to your library.

Files: `recording.json`, one `track-*.webm` per camera and microphone, `captions.vtt`, `chapters.vtt`, `poster.png` (a frame of the host camera).

Remake it with `npm run build && node scripts/make-podcast-demo.mjs` (ffmpeg with drawtext and showwaves, and the built-in Kokoro voice, set up in Settings, Voice or by the script on first run; no browser).
