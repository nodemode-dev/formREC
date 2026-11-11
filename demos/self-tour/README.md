# Demo: a tour of FormRec

A walkthrough an agent made with no person behind it. FormRec played `examples/formrec-self-tour.json` in a headless browser with a cursor, a highlight ring and captions, and recorded the page. Every chapter carries the route it shows and the code that draws it.

Open it in FormRec from Home (Demos) or Help > Demo: A Tour of FormRec. It opens in the player under a Demo bar and is never added to your library.

Files: `recording.json` (chapters, captions, resolved code anchors), `video.webm`, `captions.vtt`, `chapters.vtt`, `poster.png` (a frame of the video).

Remake it with `npm run build && node scripts/make-demos.mjs`.
