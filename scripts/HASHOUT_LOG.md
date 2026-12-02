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

## 0.11.0 The self tour on the new Studio, spoken with Kokoro (2026-12-01 EST)

Once the Studio redesign was committed, make-demos.mjs ran in full. The Studio's tools now sit in an inspector with one tab shown at a time. The script clicks the Guests and captions tab before "Let guests join on this network", and the Source tab before the title field.

`examples/formrec-self-tour.json` changed in four places:
- A ninth step, "The Takes tab", clicks `[data-inspector-tab="takes"]`.
- "Marks carry code" highlights "Marks and chapters" instead of clicking it. The Studio opens that panel itself (studio.ts sets `marks.el.open = true`), so the old click closed it and the next fill timed out.
- "A mark with code" fills `[data-marks-panel] textarea`, not the first textarea on the page.
- "Guests on this network" clicks the Guests tab instead of highlighting a toggle that is hidden behind it.

The tour is spoken. Each step's `say` is spoken with `af_heart` before the recording. The step's `holdMs` is raised to at least the line's length plus 0.3 s, so a line always ends inside its own chapter; the script stops if one would not. The recorder plays a copy of the walkthrough with those holds, written to `dist/formrec-self-tour.narrated.json` because the recorder only reads a walkthrough from inside the codebase it was given. Its root is the absolute repository path. The lines are laid at each chapter's `startMs`, which is its caption's start, normalised to -16 LUFS, and muxed into `video.webm` as an Opus mono 48 kHz 64 kb/s track. The picture is copied, not encoded again. The narration is inside `video.webm` and not a `track-*-mic.webm` beside it, because about 20 tests copy `video.webm` with `recording.json` (which lists no tracks) into a library. A separate track would have left their recordings pointing at a file they never copied. The player's walkthrough stage plays the video's own sound.

Removed:

      const child = spawn('node', [cli, 'record', 'examples/formrec-self-tour.json', '--base-url', `${base}/?token=${TOKEN}`, '--codebase', REPO], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'inherit'] })

demo-voice.mjs: the limiter's ceiling went from -4 to -5 dBFS. The 87-second tour narration reached -1.0 dBTP after Opus at -4 dBFS; at -5 dBFS it measures -2.7 dBTP and -16.4 LUFS.

The same run recorded the studio take again with the Kokoro fake microphones. Chromium loops each 24 s microphone file from the moment the device opens, and the take begins mid-loop, so Mara's line was cut to its last three seconds again. That take was not kept: the committed studio-guest, with whole lines laid in place, stays. Making the take reliably whole needs the fake microphone to start when Record is pressed, which a file-backed fake device cannot do.
