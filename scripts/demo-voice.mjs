import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_VOICE, defaultDataDir, kokoro } from '../dist/src/features/voiceover/kokoro.js'

export const HOST_VOICE = DEFAULT_VOICE
export const LOUDNESS = -16
export const TRUE_PEAK = -1.5

const engine = kokoro(defaultDataDir())
let ready

async function whenReady() {
  let status = await engine.status()
  if (status.ready) return
  if (!status.platform.supported) throw new Error(`The built-in voice does not run here: ${status.platform.note}`)
  console.log(`Setting up the built-in voice (Kokoro) in ${status.folder}`)
  if (status.job?.state !== 'running') engine.startSetup()
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000))
    status = await engine.status()
    if (status.ready) return
    if (status.job && status.job.state !== 'running') throw new Error(`The built-in voice could not be set up: ${status.job.error || status.job.state}`)
  }
}

export async function speakTo(file, text, voice = HOST_VOICE) {
  ready ??= whenReady()
  await ready
  const speech = await engine.speak(text, { voice })
  const work = await mkdtemp(path.join(tmpdir(), 'formrec-voice-'))
  try {
    const raw = path.join(work, 'line.wav')
    await writeFile(raw, speech.audio)
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-af', 'aresample=48000', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', file], { stdio: 'inherit' })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  return speech.seconds
}

const EVEN = 'highpass=f=70,acompressor=threshold=-28dB:ratio=3:attack=3:release=60'
const CEILING = 10 ** ((TRUE_PEAK - 3.5) / 20)

export function normalise(input, output) {
  const report = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', input, '-af', `${EVEN},loudnorm=I=${LOUDNESS}:TP=${TRUE_PEAK}:LRA=11:print_format=json`, '-f', 'null', '-'], { encoding: 'utf8' }).stderr
  const m = JSON.parse(report.slice(report.lastIndexOf('{'), report.lastIndexOf('}') + 1))
  const gain = LOUDNESS - Number(m.input_i)
  const filter = `${EVEN},volume=${gain.toFixed(2)}dB,alimiter=limit=${CEILING.toFixed(3)}:level=false:attack=5:release=50`
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', input, '-af', filter, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', output], { stdio: 'inherit' })
}
