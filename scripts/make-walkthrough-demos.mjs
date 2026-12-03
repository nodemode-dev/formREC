// Makes the FormVis and FormPortal walkthrough demos in demos/<id>/ with ffmpeg and the built-in Kokoro voice, no browser:
// `npm run build && node scripts/make-walkthrough-demos.mjs [id ...]`. Each is a screen take as FormREC writes one: the
// app's video as the screen track, a narrator's camera as the bubble, the narration and the video's own sound each on a
// microphone track, captions, chapters at the sections the video shows, and a few viewer comments (comments.json).
//
// The picture comes from, in this order:
//   1. demos/sources/<id>.mp4, the owner's walkthrough video dropped in (see demos/README.md for the yt-dlp line);
//      chapters then come from demos/sources/<id>.json ({ "chapters": [{ "id", "title", "at" }] }), else the chapters in
//      the yt-dlp info file demos/sources/<id>.info.json, else the walkthrough's named sections spread over the video and
//      moved to the nearest cut; captions from demos/sources/<id>.en.vtt or <id>.vtt when present; the video's own
//      sound is the narration, so no voice-over is spoken over it.
//   2. the app's promo from formai.tools (media.formai.studio), downloaded once into demos/sources/.promo/ and accepted
//      only with the SHA-256 pinned below; narrated with the built-in voice, a line per chapter.
// `--use <id>=<file>` copies a file into the drop-in path first: one command to swap the promo for the real video.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const REPO = path.resolve(import.meta.dirname, '..')
const SOURCES = path.join(REPO, 'demos', 'sources')
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' })
const seconds = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim())
const hasAudio = (file) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file]).toString().trim() !== ''
const font = execFileSync('fc-match', ['-f', '%{file}', 'DejaVu Sans:bold']).toString().trim()
const NARRATOR = { name: 'Juno', voice: 'af_heart' }

const DEMOS = {
  'formvis-walkthrough': {
    app: 'FormVis',
    title: 'A FormVis walkthrough, narrated',
    summary: 'FormVis, the Form family\'s image editor, shown section by section with a narrator: Generative Fill, Relight, Remove background and an agent finishing the picture over MCP. The screen, the narrator\'s camera, the narration and the video\'s own sound are each their own track.',
    youtube: 'https://www.youtube.com/watch?v=sKF7V_SQoF0',
    page: 'https://formai.tools/formvis/walkthrough/',
    promo: { url: 'https://media.formai.studio/media/formvis/promo/f12a8d835de1.1080p.mp4', sha256: 'f12a8d835de1dc6bf1f69c84eccc99f93a0d0f0e894a9d74c879c7d87385e74d' },
    base: '0x17131f', tint: '0xa78bfa', posterAt: 22,
    // Measured on the promo's frames: each section's heading is typed in at these seconds.
    promoChapters: [
      { id: 'intro', title: 'Meet FormVis', at: 0, say: ['This is FormVis, the image editor of the Form family.'] },
      { id: 'fill', title: 'Generative Fill', at: 5, say: ['Generative Fill.', 'Draw around what is missing, describe it, and it lands as a new layer with its own mask.'] },
      { id: 'relight', title: 'Relight', at: 17, say: ['Relight lights the picture again.', 'Drag the lights and the wet street follows, all on your own computer.'] },
      { id: 'remove-background', title: 'Remove background', at: 29, say: ['Remove background finds the subject on your computer, and keeps it as a mask you can switch off.'] },
      { id: 'agents', title: 'Your agent finishes it', at: 38, say: ['And your agent can finish it.', 'Claude Code, Codex and Cursor work in FormVis over MCP. You allow it, and each change is one undo step.'] },
      { id: 'outro', title: 'Free and open source', at: 51, say: ['FormVis is free and open source.'] },
    ],
    // The full walkthrough's sections, as its YouTube title names them.
    sections: [
      { id: 'relight', title: 'Relight' }, { id: 'fill', title: 'Generative Fill' }, { id: 'pen-brush', title: 'Pen Brush' },
      { id: 'liquify', title: 'Liquify' }, { id: 'timeline', title: 'Timeline' }, { id: 'agents', title: 'Agents' },
    ],
    comments: [
      { chapter: 'fill', after: 4, who: 'Theo', text: 'The fill lands as its own layer with a mask, so the photo underneath is never touched. That is the part I wanted.' },
      { chapter: 'relight', after: 5, who: 'Ada', text: 'Relight runs on this computer? No upload at all?' },
      { chapter: 'relight', after: 7, who: 'Juno', text: 'None. Relight runs on your computer, and the picture never leaves it.' },
      { chapter: 'agents', after: 6, who: 'Theo', text: 'One undo step per agent change makes it safe to let Claude Code try things.' },
    ],
  },
  'formportal-walkthrough': {
    app: 'FormPortal',
    title: 'A FormPortal walkthrough, narrated',
    summary: 'FormPortal, the one installer for the Form apps, shown section by section with a narrator: installing from a signed catalogue, updating and going back, files with history, and agents managing the family. The screen, the narrator\'s camera, the narration and the video\'s own sound are each their own track.',
    youtube: 'https://www.youtube.com/watch?v=dlIOEhXRbxE',
    page: 'https://formai.tools/formportal/walkthrough/',
    promo: { url: 'https://media.formai.studio/media/formportal/promo/dbcdc2bf680b.1080p.mp4', sha256: 'dbcdc2bf680bd38a8228f2da4c54519a5cbe74528a5863780226e1c083a98975' },
    base: '0x12141f', tint: '0x818cf8', posterAt: 9,
    promoChapters: [
      { id: 'intro', title: 'Meet FormPortal', at: 0, say: ['This is FormPortal, one installer for every Form app.'] },
      { id: 'install', title: 'Install every app', at: 5, say: ['Install every app from one signed catalogue.', 'Each download is checked against its SHA-256 before it is unpacked.'] },
      { id: 'update', title: 'Update, then go back', at: 15, say: ['Update, then go back.', 'Every update keeps the version it replaced.'] },
      { id: 'files', title: 'Files with history', at: 23, say: ['Files with history.', 'A version each time you save, up to twenty.'] },
      { id: 'agents', title: 'Built for agents', at: 31, say: ['And it is built for agents.', 'Claude Code, Codex and Cursor can install, update and manage the whole family for you.'] },
      { id: 'outro', title: 'Free and open source', at: 44, say: ['FormPortal is free and open source.'] },
    ],
    sections: [
      { id: 'install', title: 'Install every app' }, { id: 'update', title: 'Update, then go back' },
      { id: 'files', title: 'Files with history' }, { id: 'agents', title: 'Built for agents' },
    ],
    comments: [
      { chapter: 'install', after: 5, who: 'Ada', text: 'Checked against the SHA-256 before it unpacks. Good, that is what I look for in an installer.' },
      { chapter: 'update', after: 3, who: 'Theo', text: 'Going back to the version an update replaced, in one click, is the part I needed.' },
      { chapter: 'agents', after: 5, who: 'Ada', text: 'I asked Claude Code to update the whole family and it did, one app at a time.' },
    ],
  },
}

// --use <id>=<file>: copy the owner's video into the drop-in path, then build that demo.
const args = process.argv.slice(2)
const wanted = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--use') {
    const [id, file] = (args[++i] ?? '').split(/=(.*)/s)
    if (!DEMOS[id] || !file || !existsSync(file)) throw new Error(`--use needs <id>=<existing file>, with id one of ${Object.keys(DEMOS).join(', ')}`)
    await mkdir(SOURCES, { recursive: true })
    await copyFile(file, path.join(SOURCES, `${id}.mp4`))
    console.log(`${file} -> demos/sources/${id}.mp4`)
    wanted.push(id)
  } else if (DEMOS[args[i]]) wanted.push(args[i])
  else throw new Error(`Unknown demo ${args[i]}: one of ${Object.keys(DEMOS).join(', ')}`)
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** The promo, downloaded once and kept only when its SHA-256 matches. */
async function promoFile(promo) {
  const dir = path.join(SOURCES, '.promo')
  const file = path.join(dir, `${promo.sha256.slice(0, 12)}.mp4`)
  if (existsSync(file) && sha256(file) === promo.sha256) return file
  await mkdir(dir, { recursive: true })
  console.log(`Downloading ${promo.url}`)
  const res = await fetch(promo.url)
  if (!res.ok) throw new Error(`${promo.url}: ${res.status}`)
  const part = `${file}.part`
  await writeFile(part, Buffer.from(await res.arrayBuffer()))
  if (sha256(part) !== promo.sha256) { await rm(part, { force: true }); throw new Error(`${promo.url} does not match its pinned SHA-256`) }
  await rename(part, file)
  return file
}

/** The cuts in a video (scene changes), for placing named sections when no times are given. */
function cuts(file) {
  const out = execFileSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vf', "scale=320:-1,select='gt(scene,0.3)',showinfo", '-an', '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).toString()
  return [...out.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]))
}

/** Chapters for the owner's walkthrough: a sidecar, then the yt-dlp info file, then the named sections placed on cuts. */
function walkthroughChapters(id, demo, total, video) {
  const side = path.join(SOURCES, `${id}.json`)
  if (existsSync(side)) return JSON.parse(readFileSync(side, 'utf8')).chapters.map((c, i) => ({ id: c.id ?? `part-${i + 1}`, title: c.title, at: Number(c.at) }))
  const info = path.join(SOURCES, `${id}.info.json`)
  const listed = existsSync(info) ? JSON.parse(readFileSync(info, 'utf8')).chapters ?? [] : []
  if (listed.length > 0) {
    // A chapter named like a known section keeps that section's id, so the comments land on it.
    const used = new Set()
    return listed.map((c, i) => {
      const known = demo.sections.find((s) => !used.has(s.id) && c.title.toLowerCase().includes(s.title.toLowerCase().split(/[ ,]/)[0]))
      if (known) used.add(known.id)
      return { id: known ? known.id : `part-${i + 1}`, title: c.title, at: Number(c.start_time) }
    })
  }
  console.warn(`${id}: no chapter times (demos/sources/${id}.json or .info.json); spreading the named sections over the video's cuts`)
  const found = cuts(video)
  const step = total / (demo.sections.length + 1)
  return [{ id: 'intro', title: `Meet ${demo.app}`, at: 0 }, ...demo.sections.map((s, i) => {
    const guess = step * (i + 1)
    const near = found.reduce((best, t) => (Math.abs(t - guess) < Math.abs(best - guess) ? t : best), guess)
    return { ...s, at: Math.abs(near - guess) < step / 3 ? near : guess }
  })]
}

/** WebVTT cues from a file (YouTube's rolling auto captions are flattened: tags gone, repeats dropped). */
function readVtt(file) {
  const time = (s) => s.split(':').reduce((a, v) => a * 60 + Number(v), 0)
  const cues = []
  for (const block of readFileSync(file, 'utf8').replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0) continue
    const [a, b] = lines[at].split('-->').map((s) => time(s.trim().split(/\s/)[0]))
    const text = lines.slice(at + 1).map((l) => l.replace(/<[^>]*>/g, '').trim()).filter(Boolean)
    const last = cues.at(-1)?.text ?? ''
    const fresh = text.filter((l) => !last.split('\n').includes(l)).join(' ').trim()
    if (fresh && b - a > 0.05) cues.push({ start: a, end: b, text: fresh })
  }
  return cues
}

const stamp = (s) => {
  const ms = Math.max(0, Math.round(s * 1000))
  const p2 = (v, w = 2) => String(v).padStart(w, '0')
  return `${p2(Math.floor(ms / 3600000))}:${p2(Math.floor(ms / 60000) % 60)}:${p2(Math.floor(ms / 1000) % 60)}.${p2(ms % 1000, 3)}`
}

async function make(id) {
  const demo = DEMOS[id]
  const OUT = path.join(REPO, 'demos', id)
  const work = await mkdtemp(path.join(tmpdir(), `formrec-${id}-`))
  const dropped = path.join(SOURCES, `${id}.mp4`)
  const real = existsSync(dropped)
  const video = real ? dropped : await promoFile(demo.promo)
  const total = Math.floor(seconds(video) * 10) / 10
  const label = real ? `${demo.app} walkthrough` : `${demo.app} promo`
  console.log(`${id}: ${real ? 'the walkthrough dropped in at demos/sources' : 'the promo from formai.tools'}, ${total}s`)

  // Chapters, and what is said in each.
  const plan = (real ? walkthroughChapters(id, demo, total, video) : demo.promoChapters).filter((c) => c.at < total).sort((a, b) => a.at - b.at)
  const chapters = plan.map((c, i) => ({ ...c, end: plan[i + 1]?.at ?? total }))

  // The narration: Kokoro over the promo, a sentence per cue; the walkthrough's own voice otherwise.
  const cues = []
  const narration = path.join(work, 'narration.wav')
  if (!real) {
    const { normalise, speakTo } = await import('./demo-voice.mjs')
    const lines = []
    let n = 0
    for (const c of chapters) {
      let at = c.at + (c.at === 0 ? 0.6 : 0.5)
      for (const sentence of c.say) {
        const file = path.join(work, `line-${n++}.wav`)
        const d = await speakTo(file, sentence, NARRATOR.voice)
        if (at + d > c.end - 0.15) console.warn(`${id}: "${sentence}" runs ${(at + d - c.end).toFixed(2)}s past ${c.title}`)
        lines.push({ file, at })
        cues.push({ start: at, end: at + d, text: sentence, who: NARRATOR.name })
        at += d + 0.25
      }
    }
    const delays = lines.map((l, i) => `[${i}]adelay=${Math.round(l.at * 1000)}[d${i}]`).join(';')
    const bed = path.join(work, 'bed.wav')
    ff(...lines.flatMap((l) => ['-i', l.file]), '-filter_complex', `${delays};${lines.map((_, i) => `[d${i}]`).join('')}amix=inputs=${lines.length}:normalize=0,apad=whole_dur=${total}[a]`,
      '-map', '[a]', '-t', String(total), '-ar', '48000', '-ac', '1', bed)
    normalise(bed, narration)
  } else {
    const vtt = [`${id}.en.vtt`, `${id}.vtt`].map((f) => path.join(SOURCES, f)).find(existsSync)
    if (vtt) cues.push(...readVtt(vtt).filter((c) => c.start < total))
  }

  await mkdir(OUT, { recursive: true })
  for (const name of await readdir(OUT)) if (!name.endsWith('.md')) await rm(path.join(OUT, name), { recursive: true, force: true })

  // The screen: 1280x720 VP9, picture only, as FormREC's screen tracks are.
  ff('-i', video, '-an', '-vf', 'scale=1280:720:flags=lanczos,fps=30,format=yuv420p', '-t', String(total),
    '-c:v', 'libvpx-vp9', '-crf', '38', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-g', '150', path.join(OUT, 'track-screen.webm'))

  // The video's own sound on a microphone track: under the narration over the promo, the narration itself otherwise.
  const own = hasAudio(video)
  const soundtrack = path.join(work, 'soundtrack.wav')
  if (own) {
    const level = real ? -16 : -27
    ff('-i', video, '-vn', '-t', String(total), '-af', `loudnorm=I=${level}:TP=-2:LRA=11,apad=whole_dur=${total}`, '-ar', '48000', '-ac', '2', soundtrack)
  }

  // The narrator's camera: a card with the narrator's name and the waveform of what is heard.
  const heard = real ? (own ? soundtrack : null) : narration
  const text = (t, size, y, colour) => `drawtext=fontfile=${font}:text='${t}':fontcolor=${colour}:fontsize=${size}:x=(w-tw)/2:y=${y}`
  const who = real ? `${demo.app}` : NARRATOR.name
  const role = real ? 'walkthrough' : `narrating . ${demo.app}`
  const card = `[0]drawbox=x=0:y=0:w=640:h=360:color=${demo.tint}@0.16:t=fill,${text(who, 44, 70, 'white')},${text(role, 22, 130, '0xf7f7f7@0.75')}`
  if (heard) {
    ff('-f', 'lavfi', '-i', `color=c=${demo.base}:s=640x360:r=15:d=${total}`, '-i', heard, '-filter_complex',
      `[1]aformat=channel_layouts=mono,showwaves=s=520x90:mode=cline:rate=15:colors=${demo.tint}[w];${card}[bg];[bg][w]overlay=60:220,format=yuv420p[v]`,
      '-map', '[v]', '-t', String(total), '-c:v', 'libvpx-vp9', '-crf', '42', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-an', path.join(OUT, 'track-host-camera.webm'))
  } else {
    ff('-f', 'lavfi', '-i', `color=c=${demo.base}:s=640x360:r=15:d=${total}`, '-filter_complex', `${card},format=yuv420p[v]`,
      '-map', '[v]', '-t', String(total), '-c:v', 'libvpx-vp9', '-crf', '42', '-b:v', '0', '-an', path.join(OUT, 'track-host-camera.webm'))
  }
  if (!real) ff('-i', narration, '-c:a', 'libopus', '-b:a', '48k', path.join(OUT, 'track-host-mic.webm'))
  if (own) ff('-i', soundtrack, '-c:a', 'libopus', '-b:a', real ? '64k' : '56k', path.join(OUT, 'track-soundtrack-mic.webm'))

  const tracks = []
  const add = async (tid, kind, person, host, file) => {
    if (!existsSync(path.join(OUT, file))) return
    tracks.push({ id: tid, kind, person, host, file, offsetMs: 0, durationMs: Math.round(seconds(path.join(OUT, file)) * 1000), bytes: (await stat(path.join(OUT, file))).size, complete: true })
  }
  await add('screen', 'screen', label, true, 'track-screen.webm')
  await add('host-camera', 'camera', real ? demo.app : NARRATOR.name, true, 'track-host-camera.webm')
  await add('host-mic', 'mic', NARRATOR.name, true, 'track-host-mic.webm')
  await add('soundtrack-mic', 'mic', real ? `${label} sound` : `${label} soundtrack`, false, 'track-soundtrack-mic.webm')

  // A frame of the screen as the poster, 640x360 like the others, in 256 colours to stay small.
  ff('-ss', String(Math.min(demo.posterAt, total - 1)), '-i', path.join(OUT, 'track-screen.webm'), '-frames:v', '1', '-filter_complex',
    'scale=640:360:flags=lanczos,split[a][b];[a]palettegen=max_colors=256[p];[b][p]paletteuse=dither=sierra2_4a', path.join(OUT, 'poster.png'))

  const durationMs = Math.round(total * 1000)
  const sayOf = (c) => (c.say ? c.say.join(' ') : cues.filter((q) => q.start >= c.at && q.start < c.end).map((q) => q.text).join(' ') || c.title)
  await writeFile(path.join(OUT, 'captions.vtt'), `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.who ? `<v ${c.who}>` : ''}${c.text}`).join('\n\n')}\n`)
  await writeFile(path.join(OUT, 'chapters.vtt'), `WEBVTT\n\n${chapters.map((c) => `${c.id}\n${stamp(c.at)} --> ${stamp(c.end)}\n${c.title}`).join('\n\n')}\n`)
  const comments = demo.comments.flatMap((m, i) => {
    const c = chapters.find((x) => x.id === m.chapter)
    return c ? [{ id: `c${i + 1}`, atMs: Math.round(Math.min(c.at + m.after, c.end - 0.5) * 1000), who: m.who, text: m.text }] : []
  })
  await writeFile(path.join(OUT, 'comments.json'), `${JSON.stringify({ comments }, null, 2)}\n`)
  await writeFile(path.join(OUT, 'recording.json'), `${JSON.stringify({
    formrec: 1,
    id,
    title: demo.title,
    summary: demo.summary,
    source: 'person',
    createdAt: '2026-12-03T12:00:00.000Z',
    mode: 'screen',
    video: 'track-screen.webm',
    tracks,
    pauses: [],
    durationMs,
    viewport: { width: 1280, height: 720 },
    chapters: chapters.map((c, i) => ({ stepId: c.id, title: c.title, say: sayOf(c), startMs: i === 0 ? 0 : Math.round(c.at * 1000), endMs: Math.min(durationMs, Math.round(c.end * 1000)), code: [] })),
  }, null, 2)}\n`)
  await rm(work, { recursive: true, force: true })
  const bytes = (await Promise.all((await readdir(OUT)).map(async (f) => (await stat(path.join(OUT, f))).size))).reduce((a, b) => a + b, 0)
  console.log(`demos/${id}: ${total}s, ${tracks.length} tracks, ${chapters.length} chapters, ${cues.length} captions, ${comments.length} comments, ${(bytes / 1048576).toFixed(2)} MB`)
}

for (const id of wanted.length > 0 ? [...new Set(wanted)] : Object.keys(DEMOS)) await make(id)
