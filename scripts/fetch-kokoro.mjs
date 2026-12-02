#!/usr/bin/env node
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = path.resolve(import.meta.dirname, '..')
const engineUrl = pathToFileURL(path.join(REPO, 'dist/src/features/voiceover/kokoro.js')).href
const { kokoro, defaultDataDir } = await import(engineUrl).catch(() => {
  console.error('Build FormREC first (npm run build): dist/src/features/voiceover/kokoro.js is missing.')
  process.exit(1)
})

const dataDir = path.resolve(process.argv[2] ?? defaultDataDir())
const engine = kokoro(dataDir)
const before = await engine.status()
if (before.ready) {
  console.log(`The built-in voice is already set up in ${before.folder}.`)
  process.exit(0)
}
if (!before.platform.supported) {
  console.error(before.platform.note)
  process.exit(1)
}

process.on('SIGINT', () => { engine.cancelSetup() })
engine.startSetup()
const mb = (n) => (n / 1048576).toFixed(1)
let last = ''
for (;;) {
  await new Promise((r) => setTimeout(r, 500))
  const { job } = await engine.status()
  if (!job) break
  const line = job.step === 'model' && job.total > 0 ? `model ${mb(job.done)} of ${mb(job.total)} MB` : job.step
  if (line !== last && job.state === 'running') { console.log(line); last = line }
  if (job.state === 'done') { console.log(`The built-in voice is set up in ${engine.folder()}.`); process.exit(0) }
  if (job.state === 'cancelled') { console.error('Cancelled. Run this again to go on from where it stopped.'); process.exit(130) }
  if (job.state === 'failed') { console.error(job.error); process.exit(1) }
}
