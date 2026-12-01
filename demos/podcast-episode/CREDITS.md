# Credits

Made by `scripts/make-podcast-demo.mjs` for this repository; no third-party media and no real people.

- The camera pictures are generated with FFmpeg (`color`, `drawbox`, `drawtext` with the DejaVu Sans Bold font that renders the text, and `showwaves` drawn from each speaker's own voice; the font is not shipped). "Juno", "Theo" and "Small Tracks" are invented.
- The voices are synthesised with FFmpeg's `flite` filter (CMU Flite voices `slt` and `kal`, BSD-style licence); only the spoken audio is shipped, not Flite.
- The tracks, captions, chapters and `recording.json` are written in the shape FormREC writes a studio take with a guest.

Apache-2.0, as the rest of the repository.
