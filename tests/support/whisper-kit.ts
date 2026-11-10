/** Helpers the transcripts-whisper tests share: the fake whisper-cli, its log, model files, and small real WebM audio. */
import { execFileSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readFile, truncate, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MODELS, modelsDir, type ModelName } from '../../src/features/transcripts/engine.js'
import { tempDir } from '../helpers.js'

const FAKE = path.resolve(import.meta.dirname, 'fake-whisper.mjs')

/** A copy of the fake in its own folder under the given name ("whisper-cli", "whisper-stream"): a new path per scenario. */
export async function installFake(name = 'whisper-cli'): Promise<string> {
  const dir = path.join(await tempDir('formrec-fake-whisper-'), 'bin')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  await copyFile(FAKE, file)
  await chmod(file, 0o755)
  return file
}

export interface Run { bin: string; argv: string[] }

export async function readRuns(log: string): Promise<Run[]> {
  const text = await readFile(log, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Run)
}

/** Runs that transcribed (the capability probe has no -l). */
export const transcribing = (runs: Run[]): Run[] => runs.filter((r) => r.argv.includes('-l'))

export const arg = (run: Run, flag: string): string | undefined => {
  const i = run.argv.indexOf(flag)
  return i >= 0 ? run.argv[i + 1] : undefined
}

/** A model file of exactly the pinned size (sparse: no bytes written), so the app treats it as downloaded. */
export async function placeModel(dataDir: string, name: ModelName): Promise<string> {
  await mkdir(modelsDir(dataDir), { recursive: true })
  const file = path.join(modelsDir(dataDir), MODELS[name].file)
  await writeFile(file, '')
  await truncate(file, MODELS[name].bytes)
  return file
}

/** A real WebM (Opus) of a sine tone, as long as asked. */
export function makeWebm(file: string, seconds: number, hz = 440): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${seconds}`, '-c:a', 'libopus', file])
}

/** Environment for a scenario: the fake as FORMREC_WHISPER, a log file, and what it should hear. */
export function useFake(bin: string, log: string, script: unknown, extra: Record<string, string> = {}): void {
  process.env['FORMREC_WHISPER'] = bin
  process.env['FAKE_WHISPER_LOG'] = log
  process.env['FAKE_WHISPER_SCRIPT'] = JSON.stringify(script)
  for (const [k, v] of Object.entries(extra)) process.env[k] = v
}

export function forgetFake(): void {
  for (const k of ['FORMREC_WHISPER', 'FORMREC_WHISPER_STREAM', 'FAKE_WHISPER_LOG', 'FAKE_WHISPER_SCRIPT', 'FAKE_WHISPER_SYSINFO', 'FAKE_WHISPER_STARTUP', 'FAKE_WHISPER_DELAY_MS', 'FAKE_WHISPER_DETECTED', 'FAKE_WHISPER_STREAM_LINES']) delete process.env[k]
}
