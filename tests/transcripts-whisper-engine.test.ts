/**
 * The whisper.cpp engine of the transcripts feature: the model table pinned from whisper.cpp's own files, the build's
 * capabilities read from whisper-cli's output, and the flags that follow (Auto, CPU, GPU, threads, language, translate,
 * tinydiarize), checked against a fake whisper-cli that prints the real system_info line and -oj JSON and logs its
 * arguments (tests/support/fake-whisper.mjs).
 */
import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import { backendNames, parseCapabilities, planDevice, recommendedModel, threadsFor, UNKNOWN_CAPABILITIES } from '../src/features/transcripts/capabilities.js'
import { whisperEngine, parseWhisperJson } from '../src/features/transcripts/engine.js'
import { MODEL_NAMES, MODELS, modelUrl } from '../src/features/transcripts/models.js'
import { arg, forgetFake, installFake, makeWebm, placeModel, readRuns, transcribing, useFake } from './support/whisper-kit.js'
import { tempDir } from './helpers.js'

afterEach(() => forgetFake())

const SYSTEM_INFO = {
  cpu: 'system_info: n_threads = 4 / 8 | WHISPER : COREML = 0 | OPENVINO = 0 | CPU : SSE3 = 1 | SSSE3 = 1 | AVX = 1 | AVX2 = 1 | F16C = 1 | FMA = 1 | OPENMP = 1 | ',
  metal: 'ggml_metal_init: found device: Apple M2\nsystem_info: n_threads = 4 / 8 | WHISPER : COREML = 1 | OPENVINO = 0 | METAL : EMBED_LIBRARY = 1 | CPU : NEON = 1 | ARM_FMA = 1 | ACCELERATE = 1 | ',
  cuda: 'ggml_cuda_init: found 1 CUDA devices:\n  Device 0: NVIDIA GeForce RTX 3080, compute capability 8.6\nsystem_info: n_threads = 4 / 16 | WHISPER : COREML = 0 | OPENVINO = 0 | CUDA : ARCHS = 860 | USE_GRAPHS = 1 | PEER_MAX_BATCH_SIZE = 128 | CPU : AVX2 = 1 | ',
  vulkan: 'ggml_vulkan: Found 1 Vulkan devices:\nwhisper_backend_init_gpu: using Vulkan0 backend\nsystem_info: n_threads = 4 / 8 | WHISPER : COREML = 0 | OPENVINO = 0 | CPU : AVX2 = 1 | ',
  openvino: 'system_info: n_threads = 4 / 8 | WHISPER : COREML = 0 | OPENVINO = 1 | CPU : AVX2 = 1 | ',
}

describe('the pinned models', () => {
  it('lists tiny to large-v3-turbo with the .en variants and the tinydiarize model, each with checksums and a speed note', () => {
    expect(MODEL_NAMES).toEqual(['tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en', 'small.en-tdrz', 'medium', 'medium.en', 'large-v3', 'large-v3-turbo'])
    for (const name of MODEL_NAMES) {
      const m = MODELS[name]
      expect(m.sha1, name).toMatch(/^[0-9a-f]{40}$/)
      expect(m.sha256, name).toMatch(/^[0-9a-f]{64}$/)
      expect(m.bytes, name).toBeGreaterThan(70_000_000)
      expect(m.speed.length, name).toBeGreaterThan(10)
      expect(m.file).toBe(`ggml-${name}.bin`)
      expect(m.englishOnly).toBe(name.includes('.en'))
    }
    // The SHA column of whisper.cpp's models/README.md.
    expect(MODELS['large-v3-turbo'].sha1).toBe('4af2b29d7ec73d781377bfd1758ca957a807e941')
    expect(MODELS.tiny.sha1).toBe('bd577a113a864445d4c299885e0cb97d4ba92b5f')
    expect(MODELS['small.en-tdrz'].tdrz).toBe(true)
  })

  it('downloads from the hosts whisper.cpp\'s own script uses', () => {
    expect(modelUrl('base')).toBe('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin')
    expect(modelUrl('large-v3-turbo')).toBe('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin')
    expect(modelUrl('small.en-tdrz')).toBe('https://huggingface.co/akashmjn/tinydiarize-whisper.cpp/resolve/main/ggml-small.en-tdrz.bin')
  })
})

describe('what the installed build can do', () => {
  it('reads Metal, CUDA, Vulkan, Core ML and OpenVINO from the system_info output', () => {
    expect(parseCapabilities(SYSTEM_INFO.cpu)).toMatchObject({ probed: true, metal: false, cuda: false, vulkan: false, coreml: false, openvino: false, gpu: false, threads: { used: 4, hardware: 8 } })
    expect(parseCapabilities(SYSTEM_INFO.metal)).toMatchObject({ metal: true, coreml: true, gpu: true, cuda: false })
    expect(parseCapabilities(SYSTEM_INFO.cuda)).toMatchObject({ cuda: true, gpu: true, metal: false, threads: { used: 4, hardware: 16 } })
    expect(parseCapabilities(SYSTEM_INFO.vulkan)).toMatchObject({ vulkan: true, gpu: true })
    expect(parseCapabilities(SYSTEM_INFO.openvino)).toMatchObject({ openvino: true, gpu: false })
    // The same string inside the -oj JSON.
    expect(parseCapabilities('{"systeminfo": "WHISPER : COREML = 0 | OPENVINO = 0 | CUDA : ARCHS = 860 | ", "model": {}}')).toMatchObject({ probed: true, cuda: true })
    expect(parseCapabilities('')).toEqual(UNKNOWN_CAPABILITIES)
    expect(backendNames(parseCapabilities(SYSTEM_INFO.metal))).toEqual(['Metal', 'Core ML'])
  })

  it('chooses the flags: Auto adds none, CPU adds -ng, GPU only where there is a GPU', () => {
    const cpu = parseCapabilities(SYSTEM_INFO.cpu)
    const cuda = parseCapabilities(SYSTEM_INFO.cuda)
    const openvino = parseCapabilities(SYSTEM_INFO.openvino)
    expect(planDevice(cuda, 'auto', 6)).toEqual({ args: ['-t', '6'], runs: 'default' })
    expect(planDevice(cuda, 'cpu', 6)).toEqual({ args: ['-t', '6', '-ng'], runs: 'cpu' })
    expect(planDevice(cuda, 'gpu', 6)).toEqual({ args: ['-t', '6'], runs: 'gpu' })
    expect(planDevice(openvino, 'gpu', 2)).toEqual({ args: ['-t', '2', '-oved', 'GPU'], runs: 'gpu' })
    const none = planDevice(cpu, 'gpu', 4)
    expect(none).toMatchObject({ args: ['-t', '4', '-ng'], runs: 'cpu' })
    expect(none.note).toMatch(/no GPU support/)
    // A build that was never read is not blamed: the person's choice goes through.
    expect(planDevice(UNKNOWN_CAPABILITIES, 'gpu', 4).args).toEqual(['-t', '4'])
    expect(threadsFor(0, 8)).toBe(7)
    expect(threadsFor(0, 1)).toBe(1)
    expect(threadsFor(0, 64)).toBe(8)
    expect(threadsFor(3, 8)).toBe(3)
  })

  it('suggests the turbo model for a GPU build and a small one for a CPU build', () => {
    expect(recommendedModel(parseCapabilities(SYSTEM_INFO.metal), 8)).toBe('large-v3-turbo')
    expect(recommendedModel(parseCapabilities(SYSTEM_INFO.cpu), 8)).toBe('small')
    expect(recommendedModel(parseCapabilities(SYSTEM_INFO.cpu), 4)).toBe('base')
  })
})

describe('whisper-cli runs', () => {
  /** One scenario: its own copy of the fake (the probe is cached per binary), a data folder with the model, a short WebM. */
  async function scenario(sysinfo: string, startup = '') {
    const bin = await installFake()
    const log = path.join(await tempDir(), 'runs.log')
    useFake(bin, log, { '1': [{ text: 'one', from: 0, to: 500 }], '2': [{ text: 'Hello there friend', from: 0, to: 1500 }] }, { FAKE_WHISPER_SYSINFO: sysinfo, FAKE_WHISPER_STARTUP: startup })
    const data = await tempDir()
    await placeModel(data, 'tiny')
    const media = path.join(await tempDir(), 'tone.webm')
    makeWebm(media, 2)
    return { engine: whisperEngine(data), log, media, data }
  }

  it('passes -ng for CPU, nothing extra for Auto, -t for threads, -l for the language', async () => {
    const s = await scenario('WHISPER : COREML = 0 | OPENVINO = 0 | CUDA : ARCHS = 860 | ', 'ggml_cuda_init: found 1 CUDA devices:')
    const base = { language: 'de', model: 'tiny' as const }
    const result = await s.engine.transcribe(s.media, { ...base, device: 'auto', threads: 3 }, () => undefined)
    expect(result.words.map((w) => w.text)).toEqual(['Hello', 'there', 'friend'])
    await s.engine.transcribe(s.media, { ...base, device: 'cpu', threads: 2 }, () => undefined)
    await s.engine.transcribe(s.media, { ...base, device: 'gpu', threads: 5 }, () => undefined)
    const runs = transcribing(await readRuns(s.log))
    expect(runs).toHaveLength(3)
    const [auto, cpu, gpu] = runs as [typeof runs[0], typeof runs[0], typeof runs[0]]
    expect(auto.argv).not.toContain('-ng')
    expect(arg(auto, '-t')).toBe('3')
    expect(arg(auto, '-l')).toBe('de')
    expect(cpu.argv).toContain('-ng')
    expect(arg(cpu, '-t')).toBe('2')
    expect(gpu.argv).not.toContain('-ng')
    expect(arg(gpu, '-t')).toBe('5')
    for (const r of runs) {
      expect(r.argv).toEqual(expect.arrayContaining(['-oj', '-ml', '1', '-sow', '-pp']))
      expect(r.argv).not.toContain('-tr')
      expect(r.argv).not.toContain('-tdrz')
      expect(path.basename(arg(r, '-m')!)).toBe('ggml-tiny.bin')
    }
  })

  it('probes the build once with the smallest model and falls back to the CPU when a GPU is asked for and there is none', async () => {
    const s = await scenario(SYSTEM_INFO.cpu.replace('system_info: n_threads = 4 / 8 | ', ''))
    const result = await s.engine.transcribe(s.media, { language: 'en', model: 'tiny', device: 'gpu', threads: 2 }, () => undefined)
    expect(result.note).toMatch(/no GPU support/)
    await s.engine.transcribe(s.media, { language: 'en', model: 'tiny', device: 'gpu', threads: 2 }, () => undefined)
    const runs = await readRuns(s.log)
    expect(runs.filter((r) => !r.argv.includes('-l'))).toHaveLength(1)
    expect(transcribing(runs).every((r) => r.argv.includes('-ng'))).toBe(true)
  })

  it('adds -tr to translate, only with a multilingual model, and forces English for .en models', async () => {
    const s = await scenario('WHISPER : COREML = 0 | OPENVINO = 0 | ')
    await s.engine.transcribe(s.media, { language: 'auto', model: 'tiny', translate: true }, () => undefined)
    expect(arg(transcribing(await readRuns(s.log)).at(-1)!, '-l')).toBe('auto')
    expect(transcribing(await readRuns(s.log)).at(-1)!.argv).toContain('-tr')
    await placeModel(s.data, 'base.en')
    await expect(s.engine.transcribe(s.media, { language: 'auto', model: 'base.en', translate: true }, () => undefined)).rejects.toThrow(/only knows English/)
    await s.engine.transcribe(s.media, { language: 'fr', model: 'base.en' }, () => undefined)
    expect(arg(transcribing(await readRuns(s.log)).at(-1)!, '-l')).toBe('en')
  })

  it('runs tinydiarize without -ml and labels the turns Speaker 1 and Speaker 2', async () => {
    const bin = await installFake()
    const log = path.join(await tempDir(), 'runs.log')
    useFake(bin, log, { '2': [
      { text: 'Welcome to the show.', from: 0, to: 1000, turn: true },
      { text: 'Thanks for having me.', from: 1000, to: 2000, turn: true },
    ] })
    const data = await tempDir()
    await placeModel(data, 'small.en-tdrz')
    const media = path.join(await tempDir(), 'mix.webm')
    makeWebm(media, 2)
    const result = await whisperEngine(data).transcribe(media, { language: 'en', model: 'small.en-tdrz', tdrz: true }, () => undefined)
    expect(result.words.map((w) => `${w.speaker}:${w.text}`)).toEqual(['Speaker 1:Welcome', 'Speaker 1:to', 'Speaker 1:the', 'Speaker 1:show.', 'Speaker 2:Thanks', 'Speaker 2:for', 'Speaker 2:having', 'Speaker 2:me.'])
    const run = transcribing(await readRuns(log))[0]!
    expect(run.argv).toContain('-tdrz')
    expect(run.argv).not.toContain('-ml')
    await expect(whisperEngine(data).transcribe(media, { language: 'en', model: 'small.en-tdrz', tdrz: false }, () => undefined)).resolves.toBeTruthy()
  })

  it('reads speaker turns from the JSON by themselves', () => {
    const json = { result: { language: 'en' }, transcription: [
      { offsets: { from: 0, to: 600 }, text: ' Hi Kim.', speaker_turn_next: true },
      { offsets: { from: 600, to: 900 }, text: ' [BLANK_AUDIO]' },
      { offsets: { from: 900, to: 1500 }, text: ' Hello Ada. [SPEAKER_TURN]' },
      { offsets: { from: 1500, to: 2000 }, text: ' Back again.' },
    ] }
    expect(parseWhisperJson(json, { tdrz: true }).words.map((w) => `${w.speaker}:${w.text}`)).toEqual(['Speaker 1:Hi', 'Speaker 1:Kim.', 'Speaker 2:Hello', 'Speaker 2:Ada.', 'Speaker 1:Back', 'Speaker 1:again.'])
  })

  it('refuses tinydiarize without its model', async () => {
    const s = await scenario('WHISPER : COREML = 0 | OPENVINO = 0 | ')
    await expect(s.engine.transcribe(s.media, { language: 'en', model: 'tiny', tdrz: true }, () => undefined)).rejects.toThrow(/small\.en-tdrz/)
  })
})
