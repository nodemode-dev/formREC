/**
 * The external tools the ai feature uses when they are present: ffmpeg for a frame at each step and for scene changes,
 * and a local text-to-speech engine (flite, espeak-ng, espeak, or macOS say) for a synthesised voice-over. Each is found
 * at run time; when one is missing the caller gets a clear message, never a crash. Nothing is downloaded.
 */
import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdtemp, rm, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export class ToolMissing extends Error {
  readonly status = 424
}

export function run(cmd: string, args: string[], timeoutMs = 60_000, input?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr) }))
      else resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
    if (input !== undefined) child.stdin?.end(input)
  })
}

const found = new Map<string, Promise<boolean>>()

export function has(cmd: string): Promise<boolean> {
  let p = found.get(cmd)
  if (!p) {
    const probe = cmd === 'say' ? ['-v', '?'] : cmd === 'ffmpeg' ? ['-version'] : ['--version']
    p = run(cmd, probe, 5000).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT')
    found.set(cmd, p)
  }
  return p
}

/** A JPEG, 640 px wide, of the picture at each time. Returns the files written (ai-frame-<n>.jpg, n from 1). */
export async function extractFrames(video: string, folder: string, times: readonly number[]): Promise<string[]> {
  if (!(await has('ffmpeg'))) throw new ToolMissing('Frames need ffmpeg, which is not installed on this computer.')
  const out: string[] = []
  for (const [i, ms] of times.slice(0, 200).entries()) {
    const name = `ai-frame-${i + 1}.jpg`
    const tmp = path.join(folder, `${name}.tmp.jpg`)
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-ss', (Math.max(0, ms + 400) / 1000).toFixed(2), '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', tmp])
      await chmod(tmp, 0o600)
      await rename(tmp, path.join(folder, name))
      out.push(name)
    } catch {
      await rm(tmp, { force: true })
      out.push('')
    }
  }
  return out
}

/** Times (ms) where the picture changes a lot, from ffmpeg's scene score; empty without ffmpeg. */
export async function sceneChanges(video: string, threshold = 0.35): Promise<number[]> {
  if (!(await has('ffmpeg'))) return []
  try {
    const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', video, '-vf', `select='gt(scene,${threshold})',showinfo`, '-an', '-f', 'null', '-'], 120_000)
    return [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Math.round(Number(m[1]) * 1000)).filter((n) => Number.isFinite(n))
  } catch {
    return []
  }
}

export const TTS_ENGINES = ['flite', 'espeak-ng', 'espeak', 'say'] as const

export async function ttsEngine(): Promise<string | undefined> {
  for (const engine of TTS_ENGINES) if (await has(engine)) return engine
  return undefined
}

/** Speak the script into a WAV file with the first local engine found. Returns the engine's name. */
export async function synthesise(script: string, file: string): Promise<string> {
  const engine = await ttsEngine()
  if (!engine) throw new ToolMissing('A voice-over needs a local text-to-speech engine (flite, espeak-ng, espeak, or say on a Mac). None is installed.')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-tts-'))
  try {
    const text = path.join(dir, 'script.txt')
    await writeFile(text, script, { mode: 0o600 })
    const wav = path.join(dir, 'voice.wav')
    if (engine === 'flite') await run('flite', ['-f', text, '-o', wav], 300_000)
    else if (engine === 'say') await run('say', ['-f', text, '-o', wav, '--data-format=LEI16@22050'], 300_000)
    else await run(engine, ['-f', text, '-w', wav], 300_000)
    // The temporary folder may be on another disk: copy, then swap in atomically beside the target.
    const near = `${file}.tmp`
    await copyFile(wav, near)
    await chmod(near, 0o600)
    await rename(near, file)
    return engine
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
