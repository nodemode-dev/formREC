/**
 * The camera bubble (web/desktop-bubble.html), in the shell's transparent, always-on-top `bubble` window over every
 * app while a screen take records (R1-14), so the screen recording carries it. Drag it anywhere; double-click fills
 * the display with it and back (R1-18). Its shape and mirroring are the viewer's current choices in the studio's
 * effects panel (GET /api/effects/-/prefs: { stored, prefs: { bubble: { shape }, mirror } }; a portrait bubble shows
 * rounded, a landscape one is drawn 16:9 across the square window), else a mirrored circle.
 */
import { invoke, pageToken } from './desktop-logic.js'
import { hideBrowserMenu } from './browser-menu.js'
import { holdPageWhile } from './reload-guard.js'

hideBrowserMenu()
holdPageWhile(() => true)
const SHAPES = new Set(['circle', 'rounded', 'square', 'landscape'])
const root = document.querySelector<HTMLElement>('[data-desktop-bubble]')
const video = document.querySelector<HTMLVideoElement>('[data-desktop-bubble-video]')
let filled = false

async function layout(): Promise<void> {
  if (!root) return
  try {
    const res = await fetch('/api/effects/-/prefs', { headers: { Authorization: `Bearer ${pageToken(location.search)}` } })
    if (!res.ok) return
    const value = (await res.json()) as { stored?: unknown; prefs?: { bubble?: { shape?: unknown }; mirror?: unknown } }
    if (value.stored !== true || !value.prefs) return
    const shape = value.prefs.bubble?.shape === 'portrait' ? 'rounded' : value.prefs.bubble?.shape
    if (typeof shape === 'string' && SHAPES.has(shape)) root.dataset.shape = shape
    if (typeof value.prefs.mirror === 'boolean') root.dataset.mirror = String(value.prefs.mirror)
  } catch {
    // No effects layout: the defaults in the markup stay.
  }
}

async function camera(): Promise<void> {
  if (!video || !root) return
  try {
    video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
    root.dataset.camera = 'on'
  } catch {
    root.dataset.camera = 'off'
  }
}

root?.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || event.detail > 1 || filled) return
  void invoke('plugin:window|start_dragging', { label: 'bubble' })
})
root?.addEventListener('dblclick', () => {
  filled = !filled
  if (root) root.dataset.fill = String(filled)
  void invoke('desktop_bubble_fill', { fill: filled })
})

;(window as unknown as { formrecDesktopState: (t: { state?: string }) => void }).formrecDesktopState = (take) => {
  if (root && typeof take?.state === 'string') root.dataset.state = take.state
}

void layout()
void camera()
