/**
 * The playback noise filter (Loom's "Noise filter" in the web player): the same RNNoise suppressor as at capture, run
 * over a recording's media elements through Web Audio, in the player and on share pages. Downloads and exports keep the
 * original audio (the edit exporter's "Apply noise filter" is the only way the file itself changes).
 *
 * Routing a media element into Web Audio cannot be undone, so the graph is built once, on first use, and from then on
 * the filter is switched with a message to the worklet: on and off never pause, seek or rebuild anything. An element
 * is routed only while the context is running (a suspended context would silence it), so a page that has not been
 * clicked yet plays the original until the first play. If the suppressor cannot load, the original keeps playing.
 */
import { createNoiseNode, noiseSupported, type NoiseHandle } from './effects-noise-node.js'

export interface PlayerFilter {
  /** Turn the filter on or off. Safe to call at any time, any number of times. */
  setEnabled(on: boolean): void
  /** 'idle' (never turned on), 'starting', 'on', 'off' (routed but bypassed), 'unavailable' (cannot run here). */
  state(): 'idle' | 'starting' | 'on' | 'off' | 'unavailable'
  /** True once the guard moved the filter to the light gate. */
  fellBack(): boolean
  /** The level going into the filter and coming out of it right now (0 to 1), summed over the routed elements. */
  levels(): { input: number; output: number }
  destroy(): void
}

/** The elements whose sound a viewer hears: not the muted camera bubble and tiles. */
function audible(root: ParentNode): HTMLMediaElement[] {
  return [...root.querySelectorAll<HTMLMediaElement>('video, audio')].filter((el) => !el.muted)
}

/**
 * `root` is searched for the elements to filter (those a viewer can hear); a page that knows its elements, such as the
 * share page's one video, passes them in `elements` instead. `base` is where effects-noise.js and rnnoise.wasm are
 * served ('/' in the app, '/s/' on share pages).
 */
export function createPlayerFilter(root: ParentNode, opts: { base?: string; elements?: () => HTMLMediaElement[]; signal?: AbortSignal; onChange?: () => void } = {}): PlayerFilter {
  let wanted = false
  let phase: ReturnType<PlayerFilter['state']> = noiseSupported() ? 'idle' : 'unavailable'
  let fell = false
  let ctx: AudioContext | undefined
  const routed = new Set<HTMLMediaElement>()
  const handles: NoiseHandle[] = []
  const slots: { input: number; output: number }[] = []
  let starting = false

  const apply = (): void => {
    for (const h of handles) h.configure({ enabled: wanted })
    if (phase === 'on' || phase === 'off') phase = wanted ? 'on' : 'off'
    opts.onChange?.()
  }

  const start = async (): Promise<void> => {
    if (starting || phase === 'unavailable') return
    starting = true
    try {
      ctx ??= new AudioContext()
      await ctx.resume().catch(() => undefined)
      // A suspended context would mute whatever is routed through it: wait for the next play or click.
      if (ctx.state !== 'running') return
      for (const el of opts.elements?.() ?? audible(root)) {
        if (routed.has(el)) continue
        const handle = await createNoiseNode(ctx, { enabled: wanted, channels: 2, ...(opts.base ? { base: opts.base } : {}) })
        ctx.createMediaElementSource(el).connect(handle.node)
        handle.node.connect(ctx.destination)
        handle.guard(ctx, () => { fell = true; opts.onChange?.() })
        const slot = { input: 0, output: 0 }
        slots.push(slot)
        handle.onLevels((input, output) => { slot.input = input; slot.output = output })
        handles.push(handle)
        routed.add(el)
      }
      phase = wanted ? 'on' : 'off'
      opts.onChange?.()
    } catch {
      phase = 'unavailable'
      opts.onChange?.()
    } finally {
      starting = false
    }
  }

  const retry = (): void => { if (wanted && phase === 'starting') void start() }
  document.addEventListener('play', retry, true)
  document.addEventListener('pointerdown', retry, true)
  const destroy = (): void => {
    document.removeEventListener('play', retry, true)
    document.removeEventListener('pointerdown', retry, true)
    for (const h of handles) h.destroy()
    void ctx?.close().catch(() => undefined)
  }
  opts.signal?.addEventListener('abort', destroy, { once: true })

  return {
    setEnabled(on) {
      wanted = on
      if (phase === 'unavailable') return
      if (on && (phase === 'idle' || phase === 'starting')) {
        phase = 'starting'
        void start()
        return
      }
      apply()
    },
    state: () => phase,
    fellBack: () => fell,
    levels: () => ({ input: slots.reduce((a, s) => a + s.input, 0), output: slots.reduce((a, s) => a + s.output, 0) }),
    destroy,
  }
}
