# Credits

Made by `scripts/make-podcast-demo.mjs` for this repository; no third-party media and no real people.

- The camera pictures are generated with FFmpeg (`color`, `drawbox`, `drawtext` with the DejaVu Sans Bold font that renders the text, and `showwaves` drawn from each speaker's own voice; the font is not shipped). "Juno", "Theo" and "Small Tracks" are invented.
- The voices are synthesised with Kokoro-82M (Apache-2.0, model files v1.0 from the kokoro-onnx release `model-files-v1.1`) through FormREC's built-in voice: Juno is `af_heart`, Theo is `am_michael`, speed 1. Each microphone track is evened by a gentle compressor and set to -16 LUFS integrated with peaks under -1.5 dBTP. Only the spoken audio is shipped; not the model, kokoro-onnx (MIT) or the eSpeak NG it phonemises with (GPL), which ran as a separate program.
- The tracks, captions, chapters and `recording.json` are written in the shape FormREC writes a studio take with a guest.

Apache-2.0, as the rest of the repository.
