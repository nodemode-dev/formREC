# Credits

Made by `scripts/make-walkthrough-demos.mjs` for this repository.

- The picture and the soundtrack are from FormVis's promo video, the owner's own, published on formai.tools (https://formai.tools/formvis/walkthrough/, file https://media.formai.studio/media/formvis/promo/f12a8d835de1.1080p.mp4, SHA-256 f12a8d835de1dc6bf1f69c84eccc99f93a0d0f0e894a9d74c879c7d87385e74d). It was scaled to 1280x720 and re-encoded as VP9 without sound. The sound was set to -27 LUFS on a track of its own. The full walkthrough on YouTube (sKF7V_SQoF0) is the same owner's and replaces the promo when dropped in (demos/README.md). FormVis's video, its pictures and its music are Copyright 2026 NodeAgentc, Inc., from formai.tools, used with the owner's permission; they are not covered by Apache-2.0.
- The narration is synthesised with Kokoro-82M (Apache-2.0, model files v1.0 from the kokoro-onnx release `model-files-v1.1`) through FormREC's built-in voice (`af_heart`, speed 1). It is evened by a gentle compressor and set to -16 LUFS integrated. Only the spoken audio is shipped; not the model, kokoro-onnx (MIT) or the eSpeak NG it phonemises with (GPL), which ran as a separate program.
- The narrator's camera is generated with FFmpeg (`color`, `drawbox`, `drawtext` with DejaVu Sans Bold, not shipped, and `showwaves` drawn from the narration). "Juno", "Theo" and "Ada" are invented; the comments are written for this demo.
- The narration, chapters and comments are written for this demo from what the video shows.

The files FormREC wrote (`recording.json`, the captions, chapters and comments, the narration and the camera) are Apache-2.0, as the rest of the repository.
