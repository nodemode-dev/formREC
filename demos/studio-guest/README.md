# Demo: a studio take with a guest

A camera take with a host and one guest on the same network. The host records from this computer; the guest pairs with a six-digit code over HTTPS and records their own camera and microphone, sending each as it records. Each camera and microphone is its own track, placed at its offset, with the guest's camera as a tile beside the host's picture.

Open it in FormREC from Home (Demos) or Help > Demo: A Studio Take with a Guest. It opens in the player under a Demo bar and is never added to your library.

Files: `recording.json`, one `track-*.webm` per camera and microphone, `captions.vtt`, `chapters.vtt`, `poster.png` (a frame of the host camera).

Remake it with `npm run build && node scripts/make-demos.mjs`: it records a real take in two Chromium browsers, one for the host and one for the guest, with voices spoken by the built-in Kokoro voice (set up in Settings, Voice or by the script on first run).
