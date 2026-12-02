# Credits

Everything here was made by FormRec from this repository: the video is FormRec's own interface recorded in headless Chromium, and the captions and chapters come from `examples/formrec-self-tour.json`. No third-party media.

The narration is each step's `say` spoken with Kokoro-82M (Apache-2.0, model files v1.0 from the kokoro-onnx release `model-files-v1.1`) through FormREC's built-in voice, `af_heart` at speed 1. Each line is placed at its caption's start, and the track is set to -16 LUFS with peaks under -1.5 dBTP. Only the spoken audio is shipped, not the model, kokoro-onnx (MIT) or the eSpeak NG it phonemises with (GPL), which ran as a separate program.

Apache-2.0, as the rest of the repository.
