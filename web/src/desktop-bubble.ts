/**
 * The camera bubble (web/desktop-bubble.html), in the shell's transparent, always-on-top `bubble` window over every
 * app while a screen take records (R1-14), so the screen recording carries it. Drag it anywhere; double-click fills
 * the display with it and back (R1-18). Its shape and mirroring come from the effects feature's layout when the
 * server has one (GET /api/effects/layout: { shape: circle | rounded | square, mirror }), else a mirrored circle.
 */
import { invoke, pageToken } from './desktop-logic.js'

const SHAPES = new Set(['circle', 'rounded', 'square'])
const root = document.querySelector<HTMLElement>('[data-desktop-bubble]')
const video = document.querySelector<HTMLVideoElement>('[data-desktop-bubble-video]')
let filled = false

async function layout(): Promise<void> {
  if (!root) return
  try {
    const res = await fetch('/api/effects/layout', { headers: { Authorization: `Bearer ${pageToken(location.search)}` } })
    if (!res.ok) return
    const value = (await res.json()) as Record<string, unknown>
    const bubble = (value.bubble && typeof value.bubble === 'object' ? value.bubble : value) as Record<string, unknown>
    if (typeof bubble.shape === 'string' && SHAPES.has(bubble.shape)) root.dataset.shape = bubble.shape
    if (typeof bubble.mirror === 'boolean') root.dataset.mirror = String(bubble.mirror)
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
