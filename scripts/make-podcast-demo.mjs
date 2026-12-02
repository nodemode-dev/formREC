// Makes the podcast demo in demos/podcast-episode/ with ffmpeg (drawtext and showwaves) and the built-in Kokoro voice, no
// browser: `npm run build && node scripts/make-podcast-demo.mjs`. Two invented speakers, each with a camera and a microphone track, written in
// the shape FormREC writes a studio take with a guest, with a chapter per part of the episode.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HOST_VOICE, normalise, speakTo } from './demo-voice.mjs'

const REPO = path.resolve(import.meta.dirname, '..')
const OUT = path.join(REPO, 'demos', 'podcast-episode')
const work = await mkdtemp(path.join(tmpdir(), 'formrec-podcast-'))
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' })
const seconds = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim())
const font = execFileSync('fc-match', ['-f', '%{file}', 'DejaVu Sans:bold']).toString().trim()

const PEOPLE = {
  host: { name: 'Juno', voice: HOST_VOICE, base: '0x1b1724', tint: '0xf97316', role: 'the host' },
  guest: { name: 'Theo', voice: 'am_michael', base: '0x12221c', tint: '0x22c55e', role: 'the guest' },
}

const PARTS = [
  { id: 'welcome', title: 'Welcome to Small Tracks', lines: [
    ['host', 'Welcome to Small Tracks, the show about recording things well. I am Juno.'],
    ['guest', 'And I am Theo. Today we talk about why every voice gets its own track.'],
  ] },
  { id: 'why-tracks', title: 'Why a track per voice', lines: [
    ['host', 'So Theo, why not record the whole room as one file?'],
    ['guest', 'Because when one of us coughs, you can cut the cough and keep the other voice. One file cannot do that.'],
  ] },
  { id: 'levels', title: 'Levels before the take', lines: [
    ['host', 'And the levels?'],
    ['guest', 'Speak at your normal volume before you press record, and keep the meter in the green band.'],
  ] },
  { id: 'goodbye', title: 'Goodbye', lines: [
    ['host', 'That is the show. Thanks, Theo.'],
    ['guest', 'Thanks for having me. Bye for now.'],
  ] },
]

const GAP = 0.45
const LEAD = 0.6
let at = LEAD
const cues = []
const chapters = []
let n = 0
for (const part of PARTS) {
  const start = at
  for (const [who, text] of part.lines) {
    const file = path.join(work, `line-${n++}.wav`)
    await speakTo(file, text, PEOPLE[who].voice)
    const d = seconds(file)
    cues.push({ who, text, file, start: at, end: at + d })
    at += d + GAP
  }
  chapters.push({ stepId: part.id, title: part.title, say: part.lines.map(([who, t]) => `${PEOPLE[who].name}: ${t}`).join(' '), start, end: at })
}
const total = Math.ceil((at + 0.4) * 10) / 10
chapters[chapters.length - 1].end = total

await mkdir(OUT, { recursive: true })
for (const name of await readdir(OUT)) if (!name.endsWith('.md')) await rm(path.join(OUT, name), { recursive: true, force: true })

const tracks = []
for (const who of ['host', 'guest']) {
  const mine = cues.filter((c) => c.who === who)
  const mic = path.join(work, `${who}.wav`)
  const inputs = mine.flatMap((c) => ['-i', c.file])
  const delays = mine.map((c, i) => `[${i}]adelay=${Math.round(c.start * 1000)}[d${i}]`).join(';')
  const mix = `${mine.map((_, i) => `[d${i}]`).join('')}amix=inputs=${mine.length}:normalize=0,apad=whole_dur=${total}[a]`
  const bed = path.join(work, `${who}-bed.wav`)
  ff(...inputs, '-filter_complex', `${delays};${mix}`, '-map', '[a]', '-t', String(total), '-ar', '48000', '-ac', '1', bed)
  normalise(bed, mic)
  const p = PEOPLE[who]
  const micFile = `track-${who}-mic.webm`
  ff('-i', mic, '-c:a', 'libopus', '-b:a', '64k', path.join(OUT, micFile))
  const camFile = `track-${who}-camera.webm`
  const text = (t, size, y, colour) => `drawtext=fontfile=${font}:text='${t}':fontcolor=${colour}:fontsize=${size}:x=(w-tw)/2:y=${y}`
  ff('-f', 'lavfi', '-i', `color=c=${p.base}:s=640x360:r=15:d=${total}`, '-i', mic, '-filter_complex',
    `[1]showwaves=s=520x90:mode=cline:rate=15:colors=${p.tint}[w];[0]drawbox=x=0:y=0:w=640:h=360:color=${p.tint}@0.16:t=fill,${text(p.name, 44, 70, 'white')},${text(`${p.role} . Small Tracks`, 22, 130, '0xf7f7f7@0.75')}[bg];[bg][w]overlay=60:220,format=yuv420p[v]`,
    '-map', '[v]', '-t', String(total), '-c:v', 'libvpx', '-b:v', '300k', '-an', path.join(OUT, camFile))
  for (const [kind, file] of [['mic', micFile], ['camera', camFile]]) {
    const ms = Math.round(seconds(path.join(OUT, file)) * 1000)
    tracks.push({ id: `${who}-${kind}`, kind, person: who === 'host' ? 'Host' : p.name, host: who === 'host', file, offsetMs: 0, durationMs: ms, bytes: (await stat(path.join(OUT, file))).size, complete: true })
  }
}
tracks.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'mic' ? -1 : 1))

ff('-ss', '3', '-i', path.join(OUT, 'track-host-camera.webm'), '-frames:v', '1', path.join(OUT, 'poster.png'))

const stamp = (s) => {
  const ms = Math.round(s * 1000)
  const p2 = (v, w = 2) => String(v).padStart(w, '0')
  return `${p2(Math.floor(ms / 3600000))}:${p2(Math.floor(ms / 60000) % 60)}:${p2(Math.floor(ms / 1000) % 60)}.${p2(ms % 1000, 3)}`
}
await writeFile(path.join(OUT, 'captions.vtt'), `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n<v ${PEOPLE[c.who].name}>${c.text}`).join('\n\n')}\n`)
await writeFile(path.join(OUT, 'chapters.vtt'), `WEBVTT\n\n${chapters.map((c) => `${c.stepId}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.title}`).join('\n\n')}\n`)
const durationMs = Math.round(total * 1000)
await writeFile(path.join(OUT, 'recording.json'), `${JSON.stringify({
  formrec: 1,
  id: 'podcast-episode',
  title: 'A podcast episode with two speakers',
  summary: 'Juno hosts and Theo guests on Small Tracks, a short episode about recording. Each voice and each camera is its own track, so a cough on one never costs the other, and each part of the episode is a chapter.',
  source: 'person',
  createdAt: '2026-12-01T19:00:00.000Z',
  mode: 'camera',
  video: 'track-host-camera.webm',
  tracks,
  pauses: [],
  durationMs,
  chapters: chapters.map((c, i) => ({ stepId: c.stepId, title: c.title, say: c.say, startMs: i === 0 ? 0 : Math.round(c.start * 1000), endMs: Math.min(durationMs, Math.round(c.end * 1000)), code: [] })),
}, null, 2)}\n`)
await rm(work, { recursive: true, force: true })
console.log(`demos/podcast-episode: ${total}s, ${tracks.length} tracks, ${chapters.length} chapters`)
