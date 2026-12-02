# Demo: a tour of FormREC

A walkthrough an agent made with no person behind it. FormREC played `examples/formrec-self-tour.json` in a headless browser with a cursor, a highlight ring and captions, and recorded the page. Every chapter carries the route it shows and the code that draws it.

Open it in FormREC from Home (Demos) or Help > Demo: A Tour of FormREC. It opens in the player under a Demo bar and is never added to your library.

Each step's words are spoken by FormREC's built-in voice (Kokoro, `af_heart`), starting at the step's caption.

Files: `recording.json` (chapters, captions, resolved code anchors), `video.webm` (the picture, with the narration as its Opus sound track), `captions.vtt`, `chapters.vtt`, `poster.png` (a frame of the video).

Remake it with `npm run build && node scripts/make-demos.mjs`.
