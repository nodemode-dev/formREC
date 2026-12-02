# scripts/ HASHOUT log

## 0.11.0 Demo voices with Kokoro (2026-12-01 EST)

The owner called the demo voices robotic. Both demo scripts spoke through FFmpeg's `flite` filter (CMU Flite voices `slt` and `kal`). They now speak through FormREC's built-in voice, Kokoro-82M by way of `src/features/voiceover/kokoro.ts` (the voice-engine role's module), with the default voice of FormCut and FormMorpheus, `af_heart`, for both hosts. The guests have a second natural voice of their own: Theo `am_michael`, Ada `af_bella`.

`demo-voice.mjs` is shared by both scripts. It uses `kokoro(defaultDataDir())`, the same data folder as the app (`FORMREC_DATA` or `~/formrec`). If the voice is not set up yet, it runs the engine's own setup (runtime and pinned model) and waits for it, so a fresh Mac only needs `npm run build` first. `speakTo` writes each line as 48 kHz mono PCM. `normalise` sets a speaking track to -16 LUFS integrated, the speech level the task asked for and FormCut's streaming preset. First a 70 Hz high-pass, as FormCut's shipped speech has: Kokoro's male voice carried a lot below 60 Hz. Then a gentle compressor (threshold -28 dB, ratio 3), because Kokoro's peaks sit about 17 dB over its loudness. Then gain and a limiter at -4 dBFS. With a limiter at -2.5 dBFS and no compressor, the Opus encode overshot to -0.7 dBTP. With this chain every track measures -16.0 to -16.4 LUFS and -2.9 to -3.5 dBTP after Opus.

make-podcast-demo.mjs removed:

    import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
      host: { name: 'Juno', voice: 'slt', base: '0x1b1724', tint: '0xf97316', role: 'the host' },
      guest: { name: 'Theo', voice: 'kal', base: '0x12221c', tint: '0x22c55e', role: 'the guest' },
        ff('-f', 'lavfi', '-i', `flite=text='${text.replace(/'/g, '')}':voice=${PEOPLE[who].voice}`, '-ar', '48000', '-ac', '1', file)
    await rm(OUT, { recursive: true, force: true })
      ff(...inputs, '-filter_complex', `${delays};${mix}`, '-map', '[a]', '-t', String(total), '-ar', '48000', '-ac', '1', mic)

The old `rm(OUT)` deleted the tracked README.md and CREDITS.md on every run. Now only the generated files go, as exportDemo in make-demos.mjs already did. The mix is written as a bed and normalised into the mic file. The lines keep their order, their 0.6 s lead and their 0.45 s gaps. The captions and chapters follow the new line lengths, so the episode is 37.3 s instead of 34.9 s.

make-demos.mjs removed:

    ff('-f', 'lavfi', '-i', "flite=text='Welcome to the show. ...':voice=slt",
      '-filter_complex', '[0]aresample=48000,apad=whole_dur=24[a]', '-map', '[a]', '-t', '24', '-ac', '1', path.join(media, 'host.wav'))
    ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=9', '-f', 'lavfi', '-i', "flite=text='Thanks for having me. ...':voice=kal",
      '-filter_complex', '[0][1]concat=n=2:v=0:a=1,aresample=48000,apad=whole_dur=24[a]', '-map', '[a]', '-t', '24', '-ac', '1', path.join(media, 'guest.wav'))

The fake microphones keep their shape: 24 s files that Chromium loops, with the guest's line after 9 s of silence. Only the voice and the level changed. The comment lines that named flite now name Kokoro.

The full make-demos.mjs take was not run for 0.11.0. It drives the Studio and Record pages, which the studio and record-pages roles are redesigning on this branch. It also records the self tour again, and that tour's video.webm is a fixture for about 20 tests. The studio-guest demo's two mic tracks were spoken again in place instead. Each is the same line, voice and level, laid into a track of the take's length: Mara at 0.40 s of her track and Ada at 9.40 s of hers. The cameras, offsets and lengths are the take's. The "Ada answers" mark moved from 8.828 s to 9.300 s, after Mara's line ends at 9.10 s, and recording.json and chapters.vtt say so. The self tour has no voice audio (its narration is captions), so nothing in it was robotic. A spoken tour is the voice-over feature's job.
