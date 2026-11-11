/**
 * The main-thread side of the ML noise suppressor: fetch and compile the vendored RNNoise module once, add the worklet
 * (effects-noise.ts) to an audio context, make a 'formrec-noise' node, and watch the render thread so a machine that
 * cannot keep up falls back to the light gate (effects-noise-dsp.ts CpuGuard). The capture chain (effects-audio.ts) and
 * the playback filter (effects-noise-player.ts, in the player and on share pages) both use it. `base` is where the two
 * files are served: '/' in the app, '/s/' on share pages.
 */
import { CpuGuard, type RenderLoad } from './effects-noise-dsp.js'

export interface NoiseSettings { enabled: boolean; strength: number; gate: boolean }

export interface NoiseHandle {
  node: AudioWorkletNode
  configure(change: Partial<NoiseSettings>): void
  /** The level going in and coming out (0 to 1), about fifteen times a second. */
  onLevels(listener: (input: number, output: number) => void): void
  /** Falls back to the gate if the render thread is overloaded; the callback hears about it once. */
  guard(ctx: BaseAudioContext, onFallback: () => void): () => void
  destroy(): void
}

const compiled = new Map<string, Promise<WebAssembly.Module>>()
const added = new WeakMap<BaseAudioContext, Set<string>>()

/** True where the page can run the suppressor: an AudioWorklet and WebAssembly. */
export function noiseSupported(): boolean {
  return typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly !== 'undefined' && typeof AudioContext !== 'undefined'
}

function compile(base: string): Promise<WebAssembly.Module> {
  let module = compiled.get(base)
  if (!module) {
    module = fetch(`${base}rnnoise.wasm`)
      .then((response) => {
        if (!response.ok) throw new Error(`rnnoise.wasm answered ${response.status}`)
        return response.arrayBuffer()
      })
      .then((bytes) => WebAssembly.compile(bytes))
    module.catch(() => compiled.delete(base))
    compiled.set(base, module)
  }
  return module
}

/** `channels`: 1 for a microphone (one RNNoise state), 2 for a recording's picture-and-voice mix. */
export async function createNoiseNode(ctx: BaseAudioContext, opts: Partial<NoiseSettings> & { base?: string; channels?: 1 | 2 } = {}): Promise<NoiseHandle> {
  const base = opts.base ?? '/'
  const module = await compile(base)
  const have = added.get(ctx) ?? new Set<string>()
  if (!have.has(base)) {
    await ctx.audioWorklet.addModule(`${base}effects-noise.js`)
    have.add(base)
    added.set(ctx, have)
  }
  const settings: NoiseSettings = { enabled: opts.enabled ?? true, strength: opts.strength ?? 1, gate: opts.gate ?? false }
  const channels = opts.channels ?? 1
  const node = new AudioWorkletNode(ctx, 'formrec-noise', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [channels], channelCount: channels, channelCountMode: 'explicit',
    processorOptions: { module, ...settings },
  })
  const listeners: ((input: number, output: number) => void)[] = []
  node.port.onmessage = (e: MessageEvent): void => {
    const d = e.data as { type?: string; input?: number; output?: number }
    if (d.type === 'levels') for (const l of listeners) l(d.input ?? 0, d.output ?? 0)
  }
  return {
    node,
    configure(change) {
      Object.assign(settings, change)
      node.port.postMessage(change)
    },
    onLevels: (listener) => { listeners.push(listener) },
    guard(context, onFallback) {
      return watchRenderLoad(context, () => {
        settings.gate = true
        node.port.postMessage({ gate: true })
        onFallback()
      })
    },
    destroy() {
      node.port.onmessage = null
      node.disconnect()
    },
  }
}

interface Capacity extends EventTarget { start(options: { updateInterval: number }): void; stop(): void }

/**
 * Watch the context's render capacity (AudioRenderCapacity, where the browser has it) and call `onHeavy` once if the
 * suppressor is too much for this machine. Returns the function that stops watching. Without the API nothing is
 * watched and the suppressor keeps running.
 */
export function watchRenderLoad(ctx: BaseAudioContext, onHeavy: () => void, guard = new CpuGuard()): () => void {
  const capacity = (ctx as unknown as { renderCapacity?: Capacity }).renderCapacity
  if (!capacity) return () => undefined
  const listener = (e: Event): void => {
    const load = e as unknown as RenderLoad
    if (guard.update({ averageLoad: load.averageLoad ?? 0, peakLoad: load.peakLoad ?? 0, underrunRatio: load.underrunRatio ?? 0 })) {
      capacity.removeEventListener('update', listener)
      capacity.stop()
      onHeavy()
    }
  }
  capacity.addEventListener('update', listener)
  capacity.start({ updateInterval: 1 })
  return () => { capacity.removeEventListener('update', listener); capacity.stop() }
}
