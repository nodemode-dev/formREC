import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { kokoro } from '../voiceover/kokoro.js'
import { readVoiceSettings } from '../voiceover/store.js'

export interface TtsEngine { name: string; bin: string; style: 'flite' | 'espeak' | 'kokoro'; dataDir?: string; voice?: string; speed?: number }

function runs(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore' })
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false) }, 5000)
    child.on('error', () => { clearTimeout(timer); resolve(false) })
    child.on('close', () => { clearTimeout(timer); resolve(true) })
  })
}

export async function findTts(env: NodeJS.ProcessEnv = process.env, dataDir?: string): Promise<TtsEngine | undefined> {
  const custom = env.FORMREC_TTS?.trim()
  if (custom) {
    const style = /espeak/i.test(path.basename(custom)) ? 'espeak' : 'flite'
    return (await runs(custom, ['--version'])) ? { name: path.basename(custom), bin: custom, style } : undefined
  }
  if (!dataDir) return undefined
  const engine = kokoro(dataDir)
  if (!(await engine.status()).ready) return undefined
  const settings = await readVoiceSettings(dataDir)
  return { name: `kokoro ${settings.voice}`, bin: '', style: 'kokoro', dataDir, voice: settings.voice, speed: settings.speed }
}

export async function synthesize(engine: TtsEngine, text: string, out: string): Promise<void> {
  const clean = text.replace(/[\u0000-\u001f]+/g, ' ').trim()
  if (engine.style === 'kokoro') {
    const speech = await kokoro(engine.dataDir!).speak(clean, { voice: engine.voice, speed: engine.speed })
    await writeFile(out, speech.audio, { mode: 0o600 })
    return
  }
  const args = engine.style === 'flite' ? ['-t', clean, '-o', out] : ['-w', out, '--', clean]
  return new Promise((resolve, reject) => {
    const child = spawn(engine.bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (b: Buffer) => { err = (err + b.toString('utf8')).slice(-4000) })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${engine.name} could not speak the text: ${err.trim() || `exit ${code}`}`))
    })
  })
}
