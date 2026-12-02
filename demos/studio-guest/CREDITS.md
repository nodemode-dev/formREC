# Credits

Made by `scripts/make-demos.mjs` for this repository; no third-party media.

- The camera pictures are generated with FFmpeg (`color`, `drawbox` and `drawtext` with the DejaVu Sans Bold font that renders the text; the font is not shipped). "Mara" and "Ada" are invented names.
- The voices are synthesised with Kokoro-82M (Apache-2.0, model files v1.0 from the kokoro-onnx release `model-files-v1.1`) through FormREC's built-in voice: Mara is `af_heart`, Ada is `af_bella`, speed 1, each set to -16 LUFS with peaks under -1.5 dBTP. Only the spoken audio is shipped; not the model, kokoro-onnx (MIT) or the eSpeak NG it phonemises with (GPL), which ran as a separate program.
- FormREC recorded the take: each browser used the files above as its camera and microphone. In 0.11.0 the two microphone tracks were spoken again with Kokoro in place of the old Flite voices, at the take's offsets and lengths: Mara's whole line in "Mara opens the show" (0.46 to 9.10 s) and Ada's in "Ada answers" (9.50 to 17.30 s, the mark moved from 8.83 to 9.30 s). The cameras are the recorded ones.

Apache-2.0, as the rest of the repository.
