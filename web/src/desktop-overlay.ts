/**
 * The overlay (web/desktop-overlay.html), in the shell's transparent `overlay` window over the whole recorded display
 * while a screen take records. The shell lets clicks through it except while drawing is on, so it never gets in the
 * way. It draws, into the screen recording:
 * - the pen (R1-40): strokes while drawing is on, each fading out FADE_MS after it was drawn, as Loom's do; Escape
 *   turns drawing off;
 * - click highlights (R1-41): a ripple where the shell's system-wide click hook saw a click (x, y from 0 to 1);
 * - confetti (R1-42): a burst from the top of the display.
 * The colours are tokens (desktop.css, [data-desktop-page="overlay"]), read once.
 */
import { invoke } from './desktop-logic.js'
import { hideBrowserMenu } from './browser-menu.js'
import { holdPageWhile } from './reload-guard.js'

hideBrowserMenu()
holdPageWhile(() => true)
export const FADE_MS = 5000
const RIPPLE_MS = 650
const CONFETTI_MS = 2600

const canvas = document.querySelector<HTMLCanvasElement>('[data-desktop-canvas]')
const ctx = canvas?.getContext('2d') ?? null
const css = getComputedStyle(document.documentElement)
const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
const PEN = token('--desktop-pen', '#f97316')
const PEN_WIDTH = Number.parseFloat(token('--desktop-pen-width', '4')) || 4
const CLICK = token('--desktop-click', '#ffd400')
const CONFETTI = token('--desktop-confetti', '#f97316 #10b981 #3b82f6 #eab308 #ec4899').split(/\s+/)

interface Stroke { points: [number, number][]; at: number }
interface Ripple { x: number; y: number; at: number }
interface Bit { x: number; y: number; vx: number; vy: number; spin: number; color: string; at: number }

const strokes: Stroke[] = []
const ripples: Ripple[] = []
let bits: Bit[] = []
let drawing = false
let current: Stroke | undefined
let frame = 0

function size(): void {
  if (!canvas || !ctx) return
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.round(innerWidth * dpr)
  canvas.height = Math.round(innerHeight * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function paint(now: number): void {
  frame = 0
  if (!canvas || !ctx) return
  ctx.clearRect(0, 0, innerWidth, innerHeight)
  for (let i = strokes.length - 1; i >= 0; i--) if (strokes[i] !== current && now - strokes[i]!.at > FADE_MS) strokes.splice(i, 1)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = PEN
  ctx.lineWidth = PEN_WIDTH
  for (const s of strokes) {
    const age = s === current ? 0 : now - s.at
    ctx.globalAlpha = Math.min(1, Math.max(0, (FADE_MS - age) / 600))
    ctx.beginPath()
    s.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)))
    ctx.stroke()
  }
  for (let i = ripples.length - 1; i >= 0; i--) {
    const r = ripples[i]!
    const k = (now - r.at) / RIPPLE_MS
    if (k >= 1) { ripples.splice(i, 1); continue }
    ctx.globalAlpha = 1 - k
    ctx.strokeStyle = CLICK
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.arc(r.x, r.y, 10 + 26 * k, 0, Math.PI * 2)
    ctx.stroke()
    ctx.fillStyle = CLICK
    ctx.globalAlpha = 0.35 * (1 - k)
    ctx.beginPath()
    ctx.arc(r.x, r.y, 10, 0, Math.PI * 2)
    ctx.fill()
  }
  bits = bits.filter((b) => now - b.at < CONFETTI_MS)
  for (const b of bits) {
    const t = (now - b.at) / 1000
    ctx.globalAlpha = Math.min(1, (CONFETTI_MS - (now - b.at)) / 500)
    ctx.fillStyle = b.color
    ctx.save()
    ctx.translate(b.x + b.vx * t, b.y + b.vy * t + 900 * t * t / 2)
    ctx.rotate(b.spin * t)
    ctx.fillRect(-5, -3, 10, 6)
    ctx.restore()
  }
  ctx.globalAlpha = 1
  if (strokes.length || ripples.length || bits.length) frame = requestAnimationFrame(paint)
}

function wake(): void {
  if (!frame) frame = requestAnimationFrame(paint)
}

/** Seeded so a burst is the same in a test. */
function random(seed: number): () => number {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

export function confetti(seed = Date.now()): void {
  const rnd = random(seed)
  const now = performance.now()
  for (let i = 0; i < 160; i++) {
    bits.push({
      x: innerWidth * (0.3 + 0.4 * rnd()), y: innerHeight * 0.18,
      vx: (rnd() - 0.5) * 900, vy: -300 - rnd() * 600, spin: (rnd() - 0.5) * 12,
      color: CONFETTI[i % CONFETTI.length] ?? PEN, at: now,
    })
  }
  wake()
}

export function click(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1 || y > 1) return
  ripples.push({ x: x * innerWidth, y: y * innerHeight, at: performance.now() })
  wake()
}

export function draw(on: boolean): void {
  drawing = Boolean(on)
  document.body.dataset.drawing = String(drawing)
  current = undefined
}

canvas?.addEventListener('pointerdown', (e) => {
  if (!drawing) return
  canvas.setPointerCapture(e.pointerId)
  current = { points: [[e.clientX, e.clientY]], at: performance.now() }
  strokes.push(current)
  wake()
})
canvas?.addEventListener('pointermove', (e) => {
  if (!current) return
  current.points.push([e.clientX, e.clientY])
  if (current.points.length > 4000) current.points.shift()
  wake()
})
const end = () => {
  if (current) current.at = performance.now()
  current = undefined
  wake()
}
canvas?.addEventListener('pointerup', end)
canvas?.addEventListener('pointercancel', end)
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drawing) void invoke('desktop_control', { action: 'draw' })
})
addEventListener('resize', size)

const hooks = window as unknown as Record<string, unknown>
hooks.formrecOverlayDraw = (on: unknown) => draw(on === true)
hooks.formrecOverlayClick = (c: { x?: unknown; y?: unknown } | undefined) => click(Number(c?.x), Number(c?.y))
hooks.formrecOverlayConfetti = () => confetti()
hooks.formrecDesktopState = (take: { state?: string } | undefined) => {
  if (take?.state && take.state !== 'recording' && take.state !== 'paused') draw(false)
}

size()
