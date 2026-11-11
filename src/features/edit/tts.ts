/**
 * Text to speech on this computer (R2-10): flite, espeak-ng or espeak when one is installed, or the program in
 * FORMREC_TTS (called like flite: -t <text> -o <file.wav>, or like espeak when its name contains "espeak"). The voice is
 * the engine's own synthetic voice, not the speaker's, and the editor says so. Nothing is downloaded.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

export interface TtsEngine { name: string; bin: string; style: 'flite' | 'espeak' }

function runs(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore' })
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false) }, 5000)
    child.on('error', () => { clearTimeout(timer); resolve(false) })
    child.on('close', () => { clearTimeout(timer); resolve(true) })
  })
}

export async function findTts(env: NodeJS.ProcessEnv = process.env): Promise<TtsEngine | undefined> {
  const custom = env.FORMREC_TTS?.trim()
  if (custom) {
    const style = /espeak/i.test(path.basename(custom)) ? 'espeak' : 'flite'
    return (await runs(custom, ['--version'])) ? { name: path.basename(custom), bin: custom, style } : undefined
  }
  for (const [bin, style] of [['flite', 'flite'], ['espeak-ng', 'espeak'], ['espeak', 'espeak']] as const) {
    if (await runs(bin, ['--version'])) return { name: bin, bin, style }
  }
  return undefined
}

/** Speaks text into a WAV file. The text is one argument, never a shell string. */
export function synthesize(engine: TtsEngine, text: string, out: string): Promise<void> {
  const clean = text.replace(/[\u0000-\u001f]+/g, ' ').trim()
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
