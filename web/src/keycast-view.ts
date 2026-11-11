/**
 * Keystrokes drawn over the picture: one keycap (a dark plate with the key's label), shown while the picture's clock is
 * inside a key's window (shared/keycast-math.ts keyWindows) and faded out after. Used by the player's layer
 * (web/src/features/keycast.ts) and the share page (web/src/keycast-share.ts), so both draw the same thing.
 *
 * Zero layout shift: the layer is absolutely placed over the picture with the cap inside it, in the first frame. Position
 * and size are attributes and custom properties on the layer (read by web/styles/keycast.css); showing and hiding are an
 * attribute that CSS turns into opacity and a transform. The label is the cap's text, set in place. A label is a shortcut,
 * a named key or a count, never typed text (the server never stores it), and it is set as text, not HTML.
 */
import { activeKey, cleanPrefs, keyWindows, SIZE_SHARE, type KeyEvent, type KeycastPrefs, type KeyWindow } from './keycast-math.js'

export interface KeycastData {
  keys: KeyEvent[]
  prefs: KeycastPrefs
}

/** Build the layer's box and cap (the player does; the share page's server draws the same two elements). */
export function keycastBox(): HTMLElement {
  const layer = document.createElement('div')
  layer.className = 'kc-layer'
  layer.setAttribute('data-keycast', '')
  layer.setAttribute('data-kc-active', '0')
  layer.setAttribute('data-kc-position', 'bottom-center')
  layer.setAttribute('aria-hidden', 'true')
  layer.hidden = true
  const cap = document.createElement('span')
  cap.className = 'kc-cap'
  cap.setAttribute('data-kc-cap', '')
  layer.append(cap)
  return layer
}

/** Drives one layer from a clock. `playing` tells whether to follow the clock every frame. */
export class KeycastStage {
  private windows: KeyWindow[] = []
  private current: KeyWindow | undefined
  private raf = 0
  private readonly cap: HTMLElement | null

  constructor(
    private readonly layer: HTMLElement,
    private readonly clock: () => number,
    private readonly playing: () => boolean,
  ) {
    this.cap = layer.querySelector<HTMLElement>('[data-kc-cap]')
  }

  /** New keys or new choices: place the layer and show whatever is due now. */
  load(data: KeycastData): void {
    const prefs = cleanPrefs(data.prefs)
    this.windows = keyWindows(data.keys, prefs.showMs)
    this.current = undefined
    // Same frame as the update below, so a key that is still due never blinks off; one that is not due goes off.
    this.layer.dataset['kcActive'] = '0'
    this.layer.dataset['kcPosition'] = prefs.position
    this.layer.style.setProperty('--kc-share', String(SIZE_SHARE[prefs.size - 1]))
    this.layer.hidden = !prefs.on || this.windows.length === 0
    this.update()
  }

  /** Show the key due at the clock's time. Only an attribute and the text change, and only when the key changes. */
  update(): void {
    const w = activeKey(this.windows, this.clock())
    if (w === this.current) return
    this.current = w
    if (w && this.cap && this.cap.textContent !== w.label) this.cap.textContent = w.label
    this.layer.dataset['kcActive'] = w ? '1' : '0'
    if (w) this.layer.dataset['kcLabel'] = w.label
  }

  /** Follow the picture: every frame while it plays, and once after a seek, a pause or a time update. */
  attach(video: HTMLVideoElement, signal?: AbortSignal): void {
    const frame = (): void => {
      this.update()
      this.raf = this.playing() ? requestAnimationFrame(frame) : 0
    }
    const kick = (): void => {
      this.update()
      if (this.raf === 0 && this.playing()) this.raf = requestAnimationFrame(frame)
    }
    const opts = signal ? { signal } : undefined
    for (const name of ['play', 'playing', 'seeked', 'seeking', 'pause', 'timeupdate', 'ratechange', 'loadeddata']) video.addEventListener(name, kick, opts)
    signal?.addEventListener('abort', () => this.destroy(), { once: true })
    kick()
  }

  destroy(): void {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
  }
}
