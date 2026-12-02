import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, lstat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readWav } from '../ai/avatar.js'

export const PACKAGE = 'kokoro-onnx==0.6.1'
export const RELEASE = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/'
export const MODELS: Readonly<Record<string, { sha256: string; size: number }>> = {
  'kokoro-v1.0.onnx': { sha256: 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a', size: 325505369 },
  'voices-v1.0.bin': { sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d', size: 28214398 },
}
export const DEFAULT_VOICE = 'af_heart'
export const DEFAULT_SPEED = 1
export const MIN_SPEED = 0.5
export const MAX_SPEED = 2
export const PAUSE = 0.12
const PYTHON_RANGE: [[number, number], [number, number]] = [[3, 10], [3, 13]]
const SPEAK_TIMEOUT = 600_000
const PIP_TIMEOUT = 1_800_000
const VENV_TIMEOUT = 300_000

export const LANGUAGES: Readonly<Record<string, { code: string; group: string }>> = {
  a: { code: 'en-us', group: 'American English' },
  b: { code: 'en-gb', group: 'British English' },
  e: { code: 'es', group: 'Spanish' },
  f: { code: 'fr-fr', group: 'French' },
  h: { code: 'hi', group: 'Hindi' },
  i: { code: 'it', group: 'Italian' },
  j: { code: 'ja', group: 'Japanese' },
  p: { code: 'pt-br', group: 'Brazilian Portuguese' },
  z: { code: 'cmn', group: 'Mandarin Chinese' },
}
const ACCEPTED = new Set(Object.values(LANGUAGES).map((l) => l.code))
const FIRST_GROUPS = ['American English', 'British English']

const PROBE = "import sys;print('%d %d %s'%(sys.version_info[0],sys.version_info[1],sys.executable))"

const LIST_VOICES = `
import json,sys
import numpy as np
with np.load(sys.argv[1],allow_pickle=False) as data:
 print(json.dumps(sorted(data.files)))
`

const WORKER = `
import json,sys,wave
import numpy as np
from kokoro_onnx import Kokoro
args=json.load(sys.stdin)
engine=Kokoro(args["model"],args["voices"])
parts=[];cues=[];at=0;rate=24000
for text in args["sentences"]:
 audio,rate=engine.create(text,voice=args["voice"],speed=args["speed"],lang=args["language"])
 audio=np.asarray(audio,dtype=np.float32).reshape(-1)
 if parts:
  gap=np.zeros(int(round(args["pause"]*rate)),dtype=np.float32)
  parts.append(gap);at+=len(gap)
 cues.append({"start":round(at/rate,3),"end":round((at+len(audio))/rate,3),"text":text})
 parts.append(audio);at+=len(audio)
sound=np.concatenate(parts) if parts else np.zeros(0,dtype=np.float32)
with wave.open(args["output"],"wb") as out:
 out.setnchannels(1)
 out.setsampwidth(2)
 out.setframerate(int(rate))
 out.writeframes(np.round(np.clip(sound,-1,1)*32767).astype("<i2").tobytes())
sys.stdout.write(json.dumps({"rate":int(rate),"samples":int(at),"cues":cues})+"\\n")
sys.stdout.flush()
`

export class VoiceError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message)
  }
}

class Cancelled extends Error {}

export interface Voice { id: string; name: string; language: string; group: string }
export interface Cue { start: number; end: number; text: string }
export interface Speech { audio: Buffer; seconds: number; voice: string; speed: number; cues: Cue[] }
export interface SetupJob { state: 'running' | 'done' | 'failed' | 'cancelled'; step: 'python' | 'runtime' | 'model'; done: number; total: number; error: string }
export interface VoiceStatus {
  ready: boolean
  runtime: boolean
  model: boolean
  python: string | null
  folder: string
  bytes: number
  platform: { supported: boolean; note: string }
  job: SetupJob | null
  source: { package: string; release: string; licence: string }
}

const lastLine = (text: string): string => (text ?? '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 160) ?? ''

function workerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONEXECUTABLE', 'VIRTUAL_ENV', '__PYVENV_LAUNCHER__']) delete env[name]
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONIOENCODING = 'utf-8'
  return env
}

interface Ran { code: number | null; stdout: string; stderr: string }

function run(command: string, args: string[], opts: { input?: string; timeoutMs: number; signal?: AbortSignal }): Promise<Ran> {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { env: workerEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (b: Buffer) => { stdout = (stdout + b.toString('utf8')).slice(-200_000) })
    child.stderr.on('data', (b: Buffer) => { stderr = (stderr + b.toString('utf8')).slice(-20_000) })
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs)
    const abort = (): void => { child.kill('SIGKILL') }
    opts.signal?.addEventListener('abort', abort, { once: true })
    child.on('error', (error) => { clearTimeout(timer); opts.signal?.removeEventListener('abort', abort); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); opts.signal?.removeEventListener('abort', abort); resolve({ code, stdout, stderr }) })
    child.stdin.on('error', () => undefined)
    child.stdin.end(opts.input ?? '')
  })
}

function pythonCandidates(): string[][] {
  const found: string[][] = []
  const override = process.env.FORMREC_VOICE_PYTHON?.trim()
  if (override) return [[override]]
  if (process.platform === 'darwin') {
    for (const minor of [12, 13, 11, 10]) found.push([`/Library/Frameworks/Python.framework/Versions/3.${minor}/bin/python3`])
    found.push(['/opt/homebrew/bin/python3'], ['/usr/local/bin/python3'])
  }
  found.push(['python3'], ['python'])
  if (process.platform === 'win32') found.push(['py', '-3'])
  return found
}

export function platformSupport(platform = process.platform, arch = process.arch): { supported: boolean; note: string } {
  if (platform === 'linux' && !['x64', 'arm64'].includes(arch)) return { supported: false, note: `The built-in voice runs on 64-bit computers; this one is ${arch}. Use your own voice service in Settings, AI instead.` }
  if (platform === 'win32' && arch !== 'x64') return { supported: false, note: 'On Windows the built-in voice needs a 64-bit Intel or AMD computer (the ONNX Runtime it uses has no Windows on Arm build). Use your own voice service in Settings, AI instead.' }
  if (!['darwin', 'linux', 'win32'].includes(platform)) return { supported: false, note: `The built-in voice runs on macOS, Windows and Linux, not ${platform}.` }
  return { supported: true, note: 'Needs Python 3.10 to 3.13 on this computer for its one-time setup. Runs offline after that.' }
}

export class KokoroVoice {
  private job: SetupJob | null = null
  private cancel: AbortController | null = null
  private python: string | null | undefined
  private runtimeProbe = new Map<string, boolean>()
  private voiceCache: { stamp: string; list: Voice[] } | null = null

  constructor(readonly dataDir: string) {}

  folder(): string { return path.join(this.dataDir, 'voice') }
  runtimeDir(): string { return path.join(this.folder(), 'runtime') }
  modelsDir(): string { return path.join(this.folder(), 'models') }

  runtimePython(): string {
    const override = process.env.FORMREC_VOICE_PYTHON?.trim()
    if (override && process.env.FORMREC_VOICE_PYTHON_READY === '1') return override
    return path.join(this.runtimeDir(), process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  }

  private running(): boolean { return this.job?.state === 'running' }

  private async versionOf(command: string[]): Promise<string | null> {
    try {
      const done = await run(command[0]!, [...command.slice(1), '-c', PROBE], { timeoutMs: 20_000 })
      if (done.code !== 0) return null
      const [major, minor, ...rest] = lastLine(done.stdout).split(' ')
      const v: [number, number] = [Number(major), Number(minor)]
      const lo = PYTHON_RANGE[0]
      const hi = PYTHON_RANGE[1]
      const inRange = (v[0] > lo[0] || (v[0] === lo[0] && v[1] >= lo[1])) && (v[0] < hi[0] || (v[0] === hi[0] && v[1] <= hi[1]))
      return inRange ? rest.join(' ') || null : null
    } catch {
      return null
    }
  }

  async findPython(fresh = false): Promise<string | null> {
    if (!fresh && this.python !== undefined) return this.python
    let found: string | null = null
    for (const candidate of pythonCandidates()) {
      found = await this.versionOf(candidate)
      if (found) break
    }
    this.python = found
    return found
  }

  private async runtimeWorks(setup = false): Promise<boolean> {
    const python = this.runtimePython()
    if (!existsSync(python)) return false
    const known = this.runtimeProbe.get(python)
    if (known !== undefined) return known
    if (this.running() && !setup) return false
    let works = false
    try {
      works = (await run(python, ['-c', 'import kokoro_onnx'], { timeoutMs: 120_000 })).code === 0
    } catch {
      works = false
    }
    this.runtimeProbe.set(python, works)
    return works
  }

  async modelReady(): Promise<boolean> {
    for (const [name, { size }] of Object.entries(MODELS)) {
      const s = await stat(path.join(this.modelsDir(), name)).catch(() => undefined)
      if (!s?.isFile() || s.size !== size) return false
    }
    return true
  }

  private forget(): void {
    this.runtimeProbe.clear()
    this.voiceCache = null
  }

  private async size(dir: string): Promise<number> {
    let total = 0
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) total += await this.size(full)
      else total += (await lstat(full).catch(() => undefined))?.size ?? 0
    }
    return total
  }

  async status(): Promise<VoiceStatus> {
    const runtime = await this.runtimeWorks()
    const model = await this.modelReady()
    return {
      ready: runtime && model,
      runtime,
      model,
      python: await this.findPython(),
      folder: this.folder(),
      bytes: existsSync(this.folder()) ? await this.size(this.folder()) : 0,
      platform: platformSupport(),
      job: this.job ? { ...this.job } : null,
      source: { package: PACKAGE, release: RELEASE, licence: 'Kokoro-82M weights Apache-2.0; kokoro-onnx MIT' },
    }
  }

  private set(changes: Partial<SetupJob>): void {
    if (this.job) this.job = { ...this.job, ...changes }
  }

  private check(): void {
    if (this.cancel?.signal.aborted) throw new Cancelled()
  }

  private async step(command: string, args: string[], timeoutMs: number, failure: string): Promise<void> {
    this.check()
    let done: Ran
    try {
      done = await run(command, args, { timeoutMs, signal: this.cancel?.signal })
    } catch (error) {
      throw new VoiceError(`${failure} ${lastLine((error as Error).message)}`.trim())
    }
    this.check()
    if (done.code !== 0) throw new VoiceError(`${failure} ${lastLine(done.stderr || done.stdout)}`.trim())
  }

  private async download(name: string, before: number): Promise<number> {
    const { sha256, size } = MODELS[name]!
    const target = path.join(this.modelsDir(), name)
    const part = `${target}.part`
    const hash = createHash('sha256')
    const have = (await stat(part).catch(() => undefined))?.size ?? 0
    const partial = have > 0 && have < size
    let received = 0
    let keep = true
    try {
      const headers: Record<string, string> = { 'User-Agent': 'FormREC' }
      if (partial) headers.Range = `bytes=${have}-`
      const res = await fetch(RELEASE + name, { headers, redirect: 'follow', signal: this.cancel?.signal })
      if (!res.url.startsWith('https://')) throw new VoiceError('a redirect left HTTPS', 502)
      if (!res.ok || !res.body) { keep = false; throw new VoiceError(`the server answered ${res.status}`, 502) }
      const resumed = partial && res.status === 206 && (res.headers.get('content-range') ?? '').startsWith(`bytes ${have}-`)
      if (resumed) {
        for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer)
        received = have
        this.set({ done: before + received })
      }
      const out = createWriteStream(part, { flags: resumed ? 'a' : 'w', mode: 0o600 })
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          this.check()
          received += chunk.length
          if (received > size) { keep = false; throw new VoiceError(`The download of ${name} is larger than it should be, so it was not kept.`, 502) }
          hash.update(chunk)
          if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()))
          this.set({ done: before + received })
        }
      } finally {
        await new Promise<void>((r) => out.end(() => r()))
      }
      if (received !== size || hash.digest('hex') !== sha256) { keep = false; throw new VoiceError(`The download of ${name} did not match its checksum, so it was not kept. Try again.`, 502) }
      await rename(part, target)
      keep = false
    } catch (error) {
      if (error instanceof VoiceError || error instanceof Cancelled) throw error
      if (this.cancel?.signal.aborted) throw new Cancelled()
      throw new VoiceError(`Could not download the voice model (${name}). Check the internet connection and try again; it goes on from where it stopped. ${lastLine((error as Error).message)}`.trim(), 502)
    } finally {
      if (!keep) await rm(part, { force: true })
    }
    return received
  }

  private async setup(): Promise<void> {
    try {
      this.set({ step: 'python' })
      const python = await this.findPython(true)
      if (!python) throw new VoiceError('The built-in voice needs Python 3.10 to 3.13 on this computer, and none was found. Install Python 3.12 from python.org, then try again.')
      this.check()
      this.set({ step: 'runtime' })
      this.forget()
      if (!(await this.runtimeWorks(true))) {
        try {
          if (!existsSync(this.runtimePython())) {
            await rm(this.runtimeDir(), { recursive: true, force: true })
            await mkdir(this.folder(), { recursive: true, mode: 0o700 })
            await this.step(python, ['-m', 'venv', this.runtimeDir()], VENV_TIMEOUT, "Could not make the voice's own Python environment. On Debian or Ubuntu, install the python3-venv package and try again.")
          }
          await this.step(this.runtimePython(), ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', PACKAGE], PIP_TIMEOUT, "Could not install the voice's runtime. Check the internet connection and try again.")
        } catch (error) {
          await rm(this.runtimeDir(), { recursive: true, force: true })
          throw error
        }
        this.forget()
        if (!(await this.runtimeWorks(true))) throw new VoiceError("The voice's runtime was installed but does not start. Remove the built-in voice and set it up again.")
      }
      this.set({ step: 'model' })
      await mkdir(this.modelsDir(), { recursive: true, mode: 0o700 })
      const total = Object.values(MODELS).reduce((s, m) => s + m.size, 0)
      let done = 0
      this.set({ done: 0, total })
      for (const [name, { size }] of Object.entries(MODELS)) {
        const file = path.join(this.modelsDir(), name)
        const s = await stat(file).catch(() => undefined)
        if (s?.isFile() && s.size === size) { done += size; this.set({ done }); continue }
        await rm(file, { force: true })
        done += await this.download(name, done)
        this.set({ done })
      }
      this.forget()
      this.set({ state: 'done', error: '' })
    } catch (error) {
      this.forget()
      if (error instanceof Cancelled) this.set({ state: 'cancelled', error: '' })
      else if (error instanceof VoiceError) this.set({ state: 'failed', error: error.message })
      else this.set({ state: 'failed', error: `Setting up the built-in voice failed. ${lastLine((error as Error).message)}`.trim() })
    }
  }

  startSetup(): SetupJob {
    if (this.running()) throw new VoiceError('The built-in voice is already being set up.')
    const support = platformSupport()
    if (!support.supported) throw new VoiceError(support.note)
    this.cancel = new AbortController()
    this.job = { state: 'running', step: 'python', done: 0, total: 0, error: '' }
    void this.setup()
    return { ...this.job }
  }

  cancelSetup(): boolean {
    if (!this.running()) return false
    this.cancel?.abort()
    return true
  }

  async remove(): Promise<boolean> {
    if (this.running()) throw new VoiceError('Wait for the setup to finish or cancel it, then remove the built-in voice.')
    this.job = null
    let removed = false
    for (const dir of [this.runtimeDir(), this.modelsDir()]) {
      if (existsSync(dir)) { await rm(dir, { recursive: true, force: true }); removed = true }
    }
    this.forget()
    if (existsSync(this.runtimeDir()) || existsSync(this.modelsDir())) throw new VoiceError("Some of the built-in voice's files could not be removed. Close anything using them and try again.")
    return removed
  }

  private async requireReady(): Promise<string> {
    if (this.running()) throw new VoiceError('The built-in voice is still being set up.')
    if (!(await this.modelReady()) || !(await this.runtimeWorks())) throw new VoiceError('Set up the built-in voice first: Settings, Voice, Set up.')
    return this.runtimePython()
  }

  async voices(): Promise<Voice[]> {
    const python = await this.requireReady()
    const file = path.join(this.modelsDir(), 'voices-v1.0.bin')
    const stamp = `${file}:${(await stat(file)).mtimeMs}`
    if (this.voiceCache?.stamp === stamp) return this.voiceCache.list.map((v) => ({ ...v }))
    const done = await run(python, ['-c', LIST_VOICES, file], { timeoutMs: 120_000 }).catch((e: Error) => { throw new VoiceError(`The built-in voice could not list its voices. ${lastLine(e.message)}`.trim(), 502) })
    let ids: unknown
    try {
      ids = done.code === 0 ? JSON.parse(done.stdout.trim().split(/\r?\n/).at(-1) ?? '') : undefined
    } catch {
      ids = undefined
    }
    if (!Array.isArray(ids)) throw new VoiceError(`The built-in voice could not list its voices. ${lastLine(done.stderr)}`.trim(), 502)
    const list = ids.map((id) => describeVoice(String(id))).sort(orderVoices)
    this.voiceCache = { stamp, list }
    return list.map((v) => ({ ...v }))
  }

  async speak(text: string, opts: { voice?: string; speed?: number; language?: string } = {}): Promise<Speech> {
    const python = await this.requireReady()
    const voice = (opts.voice ?? '').trim() || DEFAULT_VOICE
    const known = new Map((await this.voices()).map((v) => [v.id, v]))
    if (!known.has(voice)) throw new VoiceError(`There is no built-in voice named ${voice}.`, 422)
    const parts = sentences(text)
    if (parts.length === 0) throw new VoiceError('There is no text to speak.', 422)
    const code = (opts.language ?? '').trim().toLowerCase()
    const language = ACCEPTED.has(code) ? code : known.get(voice)!.language
    const speed = clampSpeed(opts.speed)
    await mkdir(this.folder(), { recursive: true, mode: 0o700 })
    const output = path.join(this.folder(), `.speak-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.wav`)
    const args = {
      model: path.join(this.modelsDir(), 'kokoro-v1.0.onnx'),
      voices: path.join(this.modelsDir(), 'voices-v1.0.bin'),
      voice, language, speed, sentences: parts, pause: PAUSE, output,
    }
    try {
      let done: Ran
      try {
        done = await run(python, ['-c', WORKER], { input: JSON.stringify(args), timeoutMs: SPEAK_TIMEOUT })
      } catch (error) {
        throw new VoiceError(`The built-in voice could not start. ${lastLine((error as Error).message)}`.trim(), 502)
      }
      if (done.code === null) throw new VoiceError('The built-in voice took too long. Try a shorter text.', 502)
      if (done.code !== 0) throw new VoiceError(`The built-in voice could not speak this text. ${lastLine(done.stderr)}`.trim(), 502)
      let report: { cues?: Cue[] }
      let audio: Buffer
      let seconds: number
      try {
        report = JSON.parse(done.stdout.split(/\r?\n/).reverse().find((l) => l.startsWith('{')) ?? '') as { cues?: Cue[] }
        audio = await readFile(output)
        const pcm = readWav(audio)
        seconds = pcm.data.length / ((pcm.bits / 8) * pcm.channels) / pcm.rate
      } catch {
        throw new VoiceError(`The built-in voice did not give back a sound. ${lastLine(done.stderr)}`.trim(), 502)
      }
      const cues = (report.cues ?? []).map((c) => ({ start: Number(c.start), end: Number(c.end), text: String(c.text) }))
      return { audio, seconds: Math.round(seconds * 1000) / 1000, voice, speed, cues }
    } finally {
      await rm(output, { force: true })
    }
  }
}

export function clampSpeed(speed: unknown): number {
  const n = Number(speed)
  return Number.isFinite(n) ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, n)) : DEFAULT_SPEED
}

export function describeVoice(id: string): Voice {
  const lang = LANGUAGES[id.slice(0, 1)] ?? { code: 'en-us', group: 'Other' }
  const tail = id.includes('_') ? id.split('_').slice(1).join('_') : id
  return { id, name: tail.slice(0, 1).toUpperCase() + tail.slice(1), language: lang.code, group: lang.group }
}

function orderVoices(a: Voice, b: Voice): number {
  const rank = (v: Voice): number => (FIRST_GROUPS.includes(v.group) ? FIRST_GROUPS.indexOf(v.group) : FIRST_GROUPS.length)
  return rank(a) - rank(b) || a.group.localeCompare(b.group) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id)
}

export function sentences(text: string): string[] {
  const pieces = (text ?? '').split(/(?<=[.!?])\s+|\s*\n\s*/).map((p) => p.trim()).filter(Boolean)
  const merged: string[] = []
  for (const piece of pieces) {
    if (merged.length > 0 && (piece.length < 3 || merged[merged.length - 1]!.length < 3)) merged[merged.length - 1] = `${merged[merged.length - 1]} ${piece}`
    else merged.push(piece)
  }
  return merged
}

const engines = new Map<string, KokoroVoice>()

export function kokoro(dataDir: string): KokoroVoice {
  const key = path.resolve(dataDir)
  let engine = engines.get(key)
  if (!engine) { engine = new KokoroVoice(key); engines.set(key, engine) }
  return engine
}

export function defaultDataDir(): string {
  return path.resolve(process.env.FORMREC_DATA?.trim() || path.join(os.homedir(), 'formrec'))
}
