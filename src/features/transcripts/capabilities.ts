/**
 * What the installed whisper.cpp build can do, read from its own output, and the command line flags that follow.
 * whisper-cli prints `system_info: n_threads = 4 / 8 | WHISPER : COREML = 0 | OPENVINO = 0 | CUDA : ARCHS = 860 | ...`
 * to stderr once it has read the audio (examples/cli/cli.cpp) and the same string as `systeminfo` in its -oj JSON; the GPU backends also announce
 * themselves while the model loads (`ggml_metal_init`, `ggml_cuda_init: found 1 CUDA devices`, `ggml_vulkan: Found 1
 * Vulkan devices`, `whisper_backend_init_gpu: using Vulkan0 backend`). A build without a backend prints nothing for it.
 * Flags used: -ng (no GPU), -t (threads), -tr (translate), -tdrz (tinydiarize), -oved (OpenVINO encoder device).
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ModelName } from './models.js'

export interface Capabilities {
  /** True when the binary was run and its output read; false when there was nothing to read (no model yet). */
  probed: boolean
  metal: boolean
  cuda: boolean
  vulkan: boolean
  coreml: boolean
  openvino: boolean
  blas: boolean
  /** Any backend that runs the model on a graphics chip. */
  gpu: boolean
  threads?: { used: number; hardware: number }
  /** The raw system_info line, for the Settings page. */
  info?: string
}

export const UNKNOWN_CAPABILITIES: Capabilities = { probed: false, metal: false, cuda: false, vulkan: false, coreml: false, openvino: false, blas: false, gpu: false }

const on = (text: string, name: string): boolean => new RegExp(`\\b${name}\\s*=\\s*[1-9]`, 'i').test(text)

/** Capabilities from whisper-cli's output (stderr, stdout, or the JSON's systeminfo): any of them may be passed. */
export function parseCapabilities(output: string): Capabilities {
  const line = /system_info:[^\n]*|"systeminfo"\s*:\s*"([^"\n]*)"/.exec(output)
  const info = line ? (line[1] ?? line[0]).trim() : undefined
  if (!info && !/ggml_|whisper_backend_init|whisper_init/.test(output)) return UNKNOWN_CAPABILITIES
  const metal = /\bMETAL\s*:|ggml_metal_init|using Metal backend/i.test(output)
  const cuda = /\bCUDA\s*:|ggml_cuda_init: found [1-9]|using CUDA\d* backend/i.test(output)
  const vulkan = /\bVULKAN\s*:|ggml_vulkan: Found [1-9]|using Vulkan\d* backend/i.test(output)
  const threads = /n_threads\s*=\s*(\d+)\s*\/\s*(\d+)/.exec(info ?? '')
  return {
    probed: true,
    metal,
    cuda,
    vulkan,
    coreml: on(info ?? output, 'COREML'),
    openvino: on(info ?? output, 'OPENVINO'),
    blas: on(info ?? output, 'BLAS'),
    gpu: metal || cuda || vulkan,
    ...(threads ? { threads: { used: Number(threads[1]), hardware: Number(threads[2]) } } : {}),
    ...(info ? { info: info.slice(0, 600) } : {}),
  }
}

/** The names of the backends this build has, for the Settings line ("Metal, Core ML"). */
export function backendNames(c: Capabilities): string[] {
  return [c.metal && 'Metal', c.cuda && 'CUDA', c.vulkan && 'Vulkan', c.coreml && 'Core ML', c.openvino && 'OpenVINO'].filter((x): x is string => Boolean(x))
}

const probes = new Map<string, Promise<Capabilities>>()

function capture(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let text = ''
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => { text = (text + chunk).slice(-60_000) })
    }
    child.on('error', () => { clearTimeout(timer); resolve(text) })
    child.on('close', () => { clearTimeout(timer); resolve(text) })
  })
}

/** One second of silence as a 16 kHz mono WAV: the least whisper-cli will read to print its system_info line. */
function silentWav(): Buffer {
  const rate = 16_000
  const data = Buffer.alloc(rate * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

/**
 * Run the binary once on a second of silence with the given model and read what it prints (system_info on stderr, the
 * GPU backends' start-up lines, and `systeminfo` in the JSON). Cached by binary and model; a new build has a new mtime.
 */
export function probeCapabilities(whisper: string, model: string | undefined, opts: { timeoutMs?: number } = {}): Promise<Capabilities> {
  if (!model) return Promise.resolve(UNKNOWN_CAPABILITIES)
  const made = async (): Promise<Capabilities> => {
    const key = `${whisper}:${(await stat(whisper).catch(() => undefined))?.mtimeMs ?? 0}:${model}`
    const known = probes.get(key)
    if (known) return known
    const work = await mkdtemp(path.join(os.tmpdir(), 'formrec-probe-'))
    const result = (async () => {
      try {
        await writeFile(path.join(work, 'silence.wav'), silentWav(), { mode: 0o600 })
        const out = path.join(work, 'out')
        const printed = await capture(whisper, ['-m', model, '-f', path.join(work, 'silence.wav'), '-oj', '-of', out], opts.timeoutMs ?? 60_000)
        const json = await readFile(`${out}.json`, 'utf8').catch(() => '')
        return parseCapabilities(`${printed}\n${json}`)
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    })()
    probes.set(key, result)
    return result
  }
  return made()
}

export type Device = 'auto' | 'cpu' | 'gpu'

export interface DevicePlan {
  /** Flags to add to the command line. */
  args: string[]
  /** What will actually run, for the job message. */
  runs: 'gpu' | 'cpu' | 'default'
  /** Something the person should know ("this build has no GPU support"). */
  note?: string
}

/** The threads whisper gets: the Settings number, or one fewer than the cores (at least 1, at most 8). */
export function threadsFor(setting: number, cpus = os.cpus().length): number {
  return setting > 0 ? Math.min(64, Math.floor(setting)) : Math.max(1, Math.min(8, cpus - 1))
}

/**
 * Auto leaves the choice to whisper.cpp, which uses a GPU backend when the build has one. CPU adds -ng. GPU adds
 * nothing when the build has a GPU backend, asks OpenVINO for its GPU when that is the only accelerator, and says so
 * (and runs on the CPU with -ng) when the build has none, so the person is not left waiting on a GPU that is not there.
 */
export function planDevice(caps: Capabilities, device: Device, threads: number): DevicePlan {
  const t = ['-t', String(threads)]
  if (device === 'cpu') return { args: [...t, '-ng'], runs: 'cpu' }
  if (device === 'gpu') {
    if (!caps.probed || caps.gpu) return { args: t, runs: 'gpu' }
    if (caps.openvino) return { args: [...t, '-oved', 'GPU'], runs: 'gpu' }
    return { args: [...t, '-ng'], runs: 'cpu', note: 'This whisper.cpp build has no GPU support (Metal, CUDA or Vulkan), so it ran on the CPU.' }
  }
  return { args: t, runs: 'default' }
}

/** The model worth downloading first on this computer: a GPU build can carry the turbo model, a CPU build should not. */
export function recommendedModel(caps: Capabilities, cpus = os.cpus().length): ModelName {
  if (caps.gpu) return 'large-v3-turbo'
  return cpus >= 8 ? 'small' : 'base'
}
