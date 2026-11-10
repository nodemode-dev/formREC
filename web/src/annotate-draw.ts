/**
 * Draws the annotate track on a 2D canvas at one moment: the player's layer, the studio's live canvas and the
 * editor's preview all call paint(). Blur and zoom are not painted here: blur areas are elements with a backdrop
 * blur (blurBoxes), zoom moves the picture (applyZoom) and paint() draws through the same view.
 */
import {
  CONFETTI_COLORS, alpha, arrowHead, confetti, contentRect, drawnAt, project, ripple, strokeCount, viewAt,
  type Item, type View,
} from './annotate-math.js'

export interface Rect { x: number; y: number; w: number; h: number }

/** Where the picture is in the canvas (CSS pixels) for a box of w x h and a video of its natural size. */
export function pictureRect(w: number, h: number, video: HTMLVideoElement | null): Rect {
  return contentRect(w, h, video?.videoWidth ?? 16, video?.videoHeight ?? 9)
}

export function paint(g: CanvasRenderingContext2D, items: readonly Item[], ms: number, pic: Rect, view: View, opts: { selected?: string } = {}): void {
  const zoom = 1 / view.w
  const P = (x: number, y: number): [number, number] => {
    const [vx, vy] = project(view, x, y)
    return [pic.x + vx * pic.w, pic.y + vy * pic.h]
  }
  g.save()
  g.beginPath()
  g.rect(pic.x, pic.y, pic.w, pic.h)
  g.clip()
  g.lineCap = 'round'
  g.lineJoin = 'round'
  for (const item of drawnAt(items, ms)) {
    const a = alpha(item, ms)
    if (a <= 0 || item.kind === 'blur') continue
    g.globalAlpha = a
    switch (item.kind) {
      case 'stroke': {
        const n = strokeCount(item, ms)
        g.strokeStyle = item.color
        g.lineWidth = Math.max(1.5, item.width * pic.w * zoom)
        g.globalAlpha = a * (item.tool === 'highlighter' ? 0.38 : 1)
        g.beginPath()
        item.points.slice(0, n).forEach((p, i) => {
          const [x, y] = P(p[0], p[1])
          if (i === 0) g.moveTo(x, y)
          else g.lineTo(x, y)
        })
        if (n === 1) { const [x, y] = P(item.points[0]![0], item.points[0]![1]); g.lineTo(x + 0.01, y) }
        g.stroke()
        break
      }
      case 'box': {
        const [x0, y0] = P(item.x, item.y)
        const [x1, y1] = P(item.x + item.w, item.y + item.h)
        g.strokeStyle = item.color
        g.lineWidth = Math.max(1.5, (item.width ?? 0.004) * pic.w * zoom)
        if (item.fill) { g.fillStyle = item.color; g.globalAlpha = a * 0.18; g.fillRect(x0, y0, x1 - x0, y1 - y0); g.globalAlpha = a }
        g.strokeRect(x0, y0, x1 - x0, y1 - y0)
        break
      }
      case 'arrow': {
        const [x1, y1] = P(item.x1, item.y1)
        const [x2, y2] = P(item.x2, item.y2)
        const w = Math.max(2, (item.width ?? 0.005) * pic.w * zoom)
        const head = Math.max(w * 2.5, 8)
        const [l, r] = arrowHead(x1, y1, x2, y2, head * 2)
        g.strokeStyle = g.fillStyle = item.color
        g.lineWidth = w
        const len = Math.hypot(x2 - x1, y2 - y1) || 1
        g.beginPath()
        g.moveTo(x1, y1)
        g.lineTo(x2 - ((x2 - x1) * head * 1.2) / len, y2 - ((y2 - y1) * head * 1.2) / len)
        g.stroke()
        g.beginPath()
        g.moveTo(x2, y2)
        g.lineTo(l[0], l[1])
        g.lineTo(r[0], r[1])
        g.closePath()
        g.fill()
        break
      }
      case 'text': {
        const [x, y] = P(item.x, item.y)
        const size = Math.max(8, (item.size ?? 0.045) * pic.h * zoom)
        g.font = `600 ${size}px system-ui, sans-serif`
        g.textBaseline = 'top'
        const lines = item.text.split('\n')
        const pad = size * 0.35
        if (item.plate !== false) {
          const width = Math.max(...lines.map((t) => g.measureText(t).width))
          g.fillStyle = 'rgba(0,0,0,0.62)'
          g.fillRect(x - pad, y - pad, width + pad * 2, lines.length * size * 1.2 + pad * 2 - size * 0.2)
        }
        g.fillStyle = item.color
        lines.forEach((t, i) => g.fillText(t, x, y + i * size * 1.2))
        break
      }
      case 'highlight': {
        const [x0, y0] = P(item.x, item.y)
        const [x1, y1] = P(item.x + item.w, item.y + item.h)
        g.fillStyle = item.color ?? '#ffd400'
        g.globalAlpha = a * 0.3
        g.fillRect(x0, y0, x1 - x0, y1 - y0)
        break
      }
      case 'click': {
        const { r, a: ra } = ripple(item, ms)
        const [x, y] = P(item.x, item.y)
        g.fillStyle = g.strokeStyle = item.color ?? '#ffd400'
        g.globalAlpha = a * ra * 0.55
        g.beginPath(); g.arc(x, y, 0.012 * pic.h * zoom, 0, Math.PI * 2); g.fill()
        g.globalAlpha = a * ra
        g.lineWidth = Math.max(2, 0.006 * pic.h)
        g.beginPath(); g.arc(x, y, r * pic.h * zoom, 0, Math.PI * 2); g.stroke()
        break
      }
      case 'confetti': {
        const s = Math.max(4, 0.014 * pic.h * zoom)
        for (const p of confetti(item, ms)) {
          const [x, y] = P(p.x, p.y)
          g.globalAlpha = a * p.a
          g.fillStyle = CONFETTI_COLORS[p.color]!
          g.save(); g.translate(x, y); g.rotate(p.rot); g.fillRect(-s / 2, -s / 4, s, s / 2); g.restore()
        }
        break
      }
      default:
        break
    }
    if (opts.selected === item.id) {
      g.globalAlpha = 1
      g.setLineDash([4, 3])
      g.strokeStyle = '#ffffff'
      g.lineWidth = 1
      const b = bounds(item)
      if (b) {
        const [x0, y0] = P(b.x, b.y)
        const [x1, y1] = P(b.x + b.w, b.y + b.h)
        g.strokeRect(x0 - 3, y0 - 3, x1 - x0 + 6, y1 - y0 + 6)
      }
      g.setLineDash([])
    }
  }
  g.restore()
}

/** An item's area on the picture, for selecting and moving it in the editor. */
export function bounds(item: Item): Rect | undefined {
  switch (item.kind) {
    case 'box': case 'highlight': case 'blur': return { x: item.x, y: item.y, w: item.w, h: item.h }
    case 'arrow': return { x: Math.min(item.x1, item.x2), y: Math.min(item.y1, item.y2), w: Math.abs(item.x2 - item.x1), h: Math.abs(item.y2 - item.y1) }
    case 'text': return { x: item.x, y: item.y, w: Math.min(1 - item.x, item.text.length * (item.size ?? 0.045) * 0.3), h: (item.size ?? 0.045) * 1.2 }
    case 'click': case 'confetti': case 'zoom': return { x: (item.x ?? 0.5) - 0.03, y: (item.y ?? 0.35) - 0.03, w: 0.06, h: 0.06 }
    case 'stroke': {
      const xs = item.points.map((p) => p[0]), ys = item.points.map((p) => p[1])
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }
    }
  }
}

/** Move an item by dx, dy on the picture (a new item; the old one is not changed). */
export function moved(item: Item, dx: number, dy: number): Item {
  const c = (v: number): number => Math.min(1, Math.max(0, v))
  switch (item.kind) {
    case 'arrow': return { ...item, x1: c(item.x1 + dx), y1: c(item.y1 + dy), x2: c(item.x2 + dx), y2: c(item.y2 + dy) }
    case 'stroke': return { ...item, points: item.points.map((p) => [c(p[0] + dx), c(p[1] + dy), p[2]]) }
    case 'box': case 'highlight': case 'blur':
      return { ...item, x: Math.min(1 - item.w, c(item.x + dx)), y: Math.min(1 - item.h, c(item.y + dy)) }
    default: return { ...item, x: c((item.x ?? 0.5) + dx), y: c((item.y ?? 0.35) + dy) } as Item
  }
}

/**
 * Keep one element per blur item in host (made once, then only shown, hidden and moved), placed over the picture
 * through the current view, with a backdrop blur.
 */
export function blurBoxes(host: HTMLElement): (items: readonly Item[], ms: number, pic: Rect, view: View) => void {
  const pool = new Map<string, HTMLElement>()
  return (items, ms, pic, view) => {
    const live = new Set<string>()
    for (const item of items) {
      if (item.kind !== 'blur') continue
      live.add(item.id)
      let el = pool.get(item.id)
      if (!el) {
        el = document.createElement('div')
        el.className = 'annotate-blur'
        el.dataset['annotateBlur'] = item.id
        el.hidden = true
        host.append(el)
        pool.set(item.id, el)
      }
      const on = alpha(item, ms) > 0
      if (el.hidden === on) el.hidden = !on
      if (!on) continue
      const [vx, vy] = project(view, item.x, item.y)
      const z = 1 / view.w
      el.style.left = `${pic.x + vx * pic.w}px`
      el.style.top = `${pic.y + vy * pic.h}px`
      el.style.width = `${item.w * z * pic.w}px`
      el.style.height = `${item.h * z * pic.h}px`
      el.style.setProperty('--annotate-blur', `${Math.max(2, (item.strength ?? 0.6) * 0.04 * pic.h * z)}px`)
    }
    for (const [id, el] of pool) if (!live.has(id)) { el.remove(); pool.delete(id) }
  }
}

const viewBox = typeof CSS !== 'undefined' && CSS.supports('object-view-box', 'inset(1px)')

/** Show the picture through view: object-view-box where the browser has it, otherwise a transform inside the box. */
export function applyZoom(video: HTMLVideoElement | null, box: Rect, pic: Rect, view: View): void {
  if (!video) return
  const full = view.w >= 0.9999
  if (viewBox) {
    const vw = video.videoWidth || 1, vh = video.videoHeight || 1
    const next = full ? '' : `inset(${view.y * vh}px ${(1 - view.x - view.w) * vw}px ${(1 - view.y - view.h) * vh}px ${view.x * vw}px)`
    if (video.style.getPropertyValue('object-view-box') !== next) video.style.setProperty('object-view-box', next)
    return
  }
  const s = 1 / view.w
  const tx = pic.x - s * (pic.x + view.x * pic.w)
  const ty = pic.y - s * (pic.y + view.y * pic.h)
  video.style.transformOrigin = '0 0'
  video.style.transform = full ? '' : `translate(${tx}px, ${ty}px) scale(${s})`
  void box
}

/** Keep a drag's pointer on el; a pointer the browser no longer knows (lifted already) is not an error. */
export function capture(el: Element, e: PointerEvent): void {
  try { el.setPointerCapture(e.pointerId) } catch { /* nothing to capture */ }
}

export { viewAt }
