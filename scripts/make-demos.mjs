// Makes FormRec's demos with FormRec itself and writes them to demos/<id>/: run `npm run build`, then
// `node scripts/make-demos.mjs`. Needs ffmpeg with drawtext, the built-in Kokoro voice, and Playwright's Chromium.
// 1. The camera pictures and voices are made here (ffmpeg colour and drawtext, Kokoro), so nothing outside needs credit.
// 2. A host and a guest on this network record a studio take, each in their own browser with those files as fake devices.
// 3. The self tour (examples/formrec-self-tour.json) is recorded headless against the same library.
// 4. Each recording is copied to demos/<id>/ with a poster, without this computer's paths or forge links.
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../dist/src/app.js'
import { HOST_VOICE, normalise, speakTo } from './demo-voice.mjs'

const REPO = path.resolve(import.meta.dirname, '..')
const work = await mkdtemp(path.join(tmpdir(), 'formrec-demos-'))
const media = path.join(work, 'media')
const data = path.join(work, 'data')
await mkdir(media, { recursive: true })
await mkdir(data, { recursive: true })
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' })
const font = execFileSync('fc-match', ['-f', '%{file}', 'DejaVu Sans:bold']).toString().trim()

function camera(name, base, tint, who, line) {
  const text = (t, size, y, colour) => `drawtext=fontfile=${font}:text='${t}':fontcolor=${colour}:fontsize=${size}:x=(w-tw)/2:y=${y}`
  ff('-f', 'lavfi', '-i', `color=c=${base}:s=640x360:r=15:d=24,format=yuv420p`, '-vf',
    [`drawbox=x=0:y=0:w=640:h=360:color=${tint}@0.18:t=fill`, text(who, 40, 130, 'white'), text(line, 22, 190, '0xf7f7f7@0.75'),
      `drawtext=fontfile=${font}:text='%{eif\\:t\\:d}s':fontcolor=${tint}:fontsize=20:x=20:y=20`].join(','),
    '-pix_fmt', 'yuv420p', path.join(media, `${name}.y4m`))
}
camera('host', '0x1b1724', '0xf97316', 'Host camera', 'Mara . the host')
camera('guest', '0x14202a', '0x2f7bf5', 'Guest camera', 'Ada . on the same Wi-Fi')
await speakTo(path.join(media, 'host-line.wav'), 'Welcome to the show. Today Ada joins us from across the room, on the same network, and each of us records our own track at full quality.', HOST_VOICE)
ff('-i', path.join(media, 'host-line.wav'), '-filter_complex', '[0]aresample=48000,apad=whole_dur=24[a]', '-map', '[a]', '-t', '24', '-ac', '1', path.join(media, 'host-bed.wav'))
normalise(path.join(media, 'host-bed.wav'), path.join(media, 'host.wav'))
await speakTo(path.join(media, 'guest-line.wav'), 'Thanks for having me. My camera and microphone go straight to your computer while we talk, so nothing is lost if the call drops.', 'af_bella')
ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=9', '-i', path.join(media, 'guest-line.wav'),
  '-filter_complex', '[0][1]concat=n=2:v=0:a=1,aresample=48000,apad=whole_dur=24[a]', '-map', '[a]', '-t', '24', '-ac', '1', path.join(media, 'guest-bed.wav'))
normalise(path.join(media, 'guest-bed.wav'), path.join(media, 'guest.wav'))

const TOKEN = 'd'.repeat(40)
const app = createApp({ dataDir: data, token: TOKEN, webDir: path.join(REPO, 'dist/web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${app.server.address().port}`
const flags = (who) => ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${media}/${who}.y4m`, `--use-file-for-fake-audio-capture=${media}/${who}.wav`, '--autoplay-policy=no-user-gesture-required']
const hostBrowser = await chromium.launch({ args: flags('host') })
const guestBrowser = await chromium.launch({ args: flags('guest') })
let studioId
try {
  const host = await (await hostBrowser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } })).newPage()
  await host.goto(`${base}/?token=${TOKEN}#/record?mode=camera`)
  await host.getByRole('button', { name: 'Get ready' }).click()
  await host.getByText('Ready. Guests can join now.').waitFor()
  await host.locator('[data-inspector-tab="guests"]').click()
  await host.getByText('Let guests join on this network').click()
  const link = (await host.locator('.link').first().textContent()).trim()
  await host.waitForFunction(() => (document.querySelector('.code')?.textContent ?? '').replace(/\D/g, '').length === 6)
  const code = (await host.locator('.code').textContent()).replace(/\D/g, '')
  const guest = await (await guestBrowser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] })).newPage()
  await guest.goto(link)
  await guest.getByPlaceholder('123 456').fill(code)
  await guest.getByPlaceholder('Your name').fill('Ada')
  await guest.getByRole('button', { name: 'Join', exact: true }).click()
  await guest.getByRole('button', { name: 'Join with my camera and microphone' }).click()
  await guest.getByText('Waiting for the host to record').waitFor({ timeout: 20_000 })
  await host.locator('.tiles video').first().waitFor({ timeout: 20_000 })
  await host.locator('[data-inspector-tab="source"]').click()
  await host.getByPlaceholder('What this recording is').fill('A studio take with a guest')
  await host.getByRole('button', { name: 'Record', exact: true }).click()
  await guest.locator('.state', { hasText: /^Recording$/ }).waitFor({ timeout: 15_000 })
  await host.waitForTimeout(8500)
  await host.keyboard.press('m')
  await host.waitForTimeout(12_000)
  await host.getByRole('button', { name: 'Stop' }).click()
  await guest.getByText('Sent: the host has your recording').waitFor({ timeout: 30_000 })
  await host.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Save'), null, { timeout: 30_000 })
  await host.getByRole('button', { name: 'Save', exact: true }).click()
  await host.waitForURL(/#\/f\//, { timeout: 30_000 })
  studioId = decodeURIComponent(host.url().split('#/f/')[1])
} finally {
  await hostBrowser.close()
  await guestBrowser.close()
}
const recordings = path.join(data, 'recordings')
const MEDIA_FILE = /^(video\.webm|captions\.vtt|chapters\.vtt|track-[a-z0-9-]+\.webm)$/

async function exportDemo(from, id, edit, posterFrom, posterAt, posterFilter) {
  const src = path.join(recordings, from)
  const out = path.join(REPO, 'demos', id)
  await mkdir(out, { recursive: true })
  for (const name of await readdir(out)) if (!name.endsWith('.md')) await rm(path.join(out, name))
  for (const name of await readdir(src)) if (MEDIA_FILE.test(name)) await copyFile(path.join(src, name), path.join(out, name))
  const rec = JSON.parse(await readFile(path.join(src, 'recording.json'), 'utf8'))
  // No commit and no forge links: the demo is remade before a release and its commits are signed (new hashes) after.
  const clean = { ...rec, id, codebase: rec.codebase ? { repoUrl: rec.codebase.repoUrl } : undefined,
    chapters: rec.chapters.map((c) => ({ ...c, code: c.code.map(({ url, ...a }) => a) })) }
  await writeFile(path.join(out, 'recording.json'), `${JSON.stringify(edit(clean), null, 2)}\n`)
  ff('-ss', posterAt, '-i', path.join(out, posterFrom), '-frames:v', '1', '-vf', posterFilter, path.join(out, 'poster.png'))
}

await exportDemo(studioId, 'studio-guest', (r) => ({
  ...r,
  summary: 'Mara records from this computer and Ada joins from a phone or laptop on the same Wi-Fi. Each camera and microphone is its own track, recorded where it was captured and sent while the take runs.',
  chapters: [
    { stepId: 'opening', title: 'Mara opens the show', say: '', startMs: 0, endMs: r.chapters[0]?.startMs ?? r.durationMs, code: [] },
    ...r.chapters.map((c) => ({ ...c, title: 'Ada answers' })),
  ],
}), 'track-host-camera.webm', '3', 'scale=640:360:force_original_aspect_ratio=increase,crop=640:360')
// The tour shows Home with the demos' posters: serve the ones made so far (the tour's own poster is the last run's).
await cp(path.join(REPO, 'demos'), path.join(REPO, 'dist/web/demos'), { recursive: true, filter: (from) => !/\.md$/.test(from) })

const walk = JSON.parse(await readFile(path.join(REPO, 'examples/formrec-self-tour.json'), 'utf8'))
walk.codebase = { ...walk.codebase, root: REPO }
const lines = new Map()
for (const step of walk.steps) {
  const file = path.join(media, `tour-${step.id}.wav`)
  const secs = await speakTo(file, step.say, HOST_VOICE)
  lines.set(step.id, { file, ms: Math.ceil(secs * 1000) })
  step.holdMs = Math.max(step.holdMs ?? 0, Math.ceil(secs * 1000) + 300)
}
const walkFile = path.join(REPO, 'dist', 'formrec-self-tour.narrated.json')
await writeFile(walkFile, `${JSON.stringify(walk, null, 2)}\n`)
const cli = path.join(REPO, 'dist/src/cli.js')
const env = { ...process.env, FORMREC_DATA: data, FORMREC_TOKEN: TOKEN }
// The recorder runs as its own process while this one keeps serving the pages it tours.
await new Promise((resolve, reject) => {
  const child = spawn('node', [cli, 'record', walkFile, '--base-url', `${base}/?token=${TOKEN}`, '--codebase', REPO], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'inherit'] })
  child.on('error', reject)
  child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the self tour recording failed (${code})`))))
})
await app.close()

const tourId = (await readdir(recordings)).find((name) => name !== studioId)
const tour = JSON.parse(await readFile(path.join(recordings, tourId, 'recording.json'), 'utf8'))
const failed = tour.chapters.filter((c) => c.error)
if (failed.length > 0) throw new Error(`the self tour has failed steps: ${failed.map((c) => `${c.title}: ${c.error}`).join('; ')}`)
await exportDemo(tourId, 'self-tour', (r) => r, 'video.webm', '4', 'scale=640:-2,crop=640:360:0:0')
const tourVideo = path.join(REPO, 'demos', 'self-tour', 'video.webm')
const tourSeconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tourVideo]).toString().trim())
const spoken = tour.chapters.map((c, i) => {
  const line = lines.get(c.stepId)
  const until = tour.chapters[i + 1]?.startMs ?? Math.round(tourSeconds * 1000)
  if (c.startMs + line.ms > until) throw new Error(`the tour's line for ${c.stepId} runs past its chapter`)
  return { ...line, at: c.startMs }
})
ff(...spoken.flatMap((l) => ['-i', l.file]), '-filter_complex',
  `${spoken.map((l, i) => `[${i}]adelay=${l.at}[d${i}]`).join(';')};${spoken.map((_, i) => `[d${i}]`).join('')}amix=inputs=${spoken.length}:normalize=0,apad=whole_dur=${tourSeconds}[a]`,
  '-map', '[a]', '-t', String(tourSeconds), '-ar', '48000', '-ac', '1', path.join(media, 'tour-bed.wav'))
normalise(path.join(media, 'tour-bed.wav'), path.join(media, 'tour-narration.wav'))
ff('-i', tourVideo, '-i', path.join(media, 'tour-narration.wav'), '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', '-t', String(tourSeconds), path.join(media, 'tour.webm'))
await copyFile(path.join(media, 'tour.webm'), tourVideo)
await rm(walkFile, { force: true })
await rm(work, { recursive: true, force: true })
console.log('demos written: demos/self-tour, demos/studio-guest')
