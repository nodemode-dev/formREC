/**
 * The annotation editor, #/annotate/<id> (R2-13 overlays, R1-49 blur afterwards, R2-46 zoom keyframes): the picture
 * with the track drawn over it, tools to add text, boxes, arrows, highlights, blur areas, zooms, clicks and confetti
 * at the playhead, selection to move and delete, an inspector for times and text, and a timeline with one bar per item
 * (drag to move in time, drag an end to change its length). Changes stay here until Save writes the track.
 *
 * Every region has its size from the first frame: the stage is a 16:9 box, the timeline a fixed-height scroller, the
 * inspector fixed rows; the recording and the track fill them when they arrive.
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { annotateApi } from './annotate-api.js'
import { applyZoom, blurBoxes, capture, moved, paint, pictureRect } from './annotate-draw.js'
import { autoZoom, clamp, contentRect, itemId, stamp, viewAt, unproject, type Item } from './annotate-math.js'
import { glyphFor, hits } from './annotate-studio.js'

type EditTool = 'select' | 'text' | 'box' | 'arrow' | 'highlight' | 'blur' | 'zoom' | 'click' | 'confetti'
const TOOLS: { tool: EditTool; glyph: string; title: string }[] = [
  { tool: 'select', glyph: 'select', title: 'Select and move (V)' },
  { tool: 'text', glyph: 'text', title: 'Text overlay (T)' },
  { tool: 'box', glyph: 'box', title: 'Box (R)' },
  { tool: 'arrow', glyph: 'arrow', title: 'Arrow (A)' },
  { tool: 'highlight', glyph: 'highlight', title: 'Highlight an area (H)' },
  { tool: 'blur', glyph: 'blur', title: 'Blur an area (B)' },
  { tool: 'zoom', glyph: 'zoom', title: 'Zoom to an area (Z)' },
  { tool: 'click', glyph: 'clicks', title: 'Click ripple (C)' },
  { tool: 'confetti', glyph: 'confetti', title: 'Confetti' },
]
const KEYS: Record<string, EditTool> = { v: 'select', t: 'text', r: 'box', a: 'arrow', h: 'highlight', b: 'blur', z: 'zoom', c: 'click' }
const DEFAULT_MS = 4000
const COLOR = '#ff6a1a'

/** Where the main picture's ms 0 is on the recording's timeline (a studio take's lead track may start late). */
function mainOffset(rec: Recording): number {
  return rec.tracks?.find((t) => t.file === rec.video)?.offsetMs ?? 0
}

export function editorView(id: string): HTMLElement {
  let rec: Recording | undefined
  let items: Item[] = []
  let selected: string | undefined
  let tool: EditTool = 'select'
  let dirty = false
  let color = COLOR

  const video = h('video', { class: 'annotate-video', preload: 'auto', playsinline: true, muted: false, 'data-annotate-video': '' }) as HTMLVideoElement
  const canvas = h('canvas', { class: 'annotate-canvas', 'data-annotate-canvas': 'editor' }) as HTMLCanvasElement
  const blurHost = h('div', { class: 'annotate-blurs' })
  const screen = h('div', { class: 'annotate-editor-screen', 'data-annotate-screen': '' }, video, blurHost, canvas)
  const stage = h('div', { class: 'annotate-editor-stage', 'data-annotate-stage': '' }, screen)

  const title = h('h1', { class: 'annotate-title', 'data-annotate-title': '' }, 'Annotate')
  const status = h('span', { class: 'annotate-status', 'data-annotate-status': '', 'aria-live': 'polite' }, 'Loading')
  const saveBtn = h('button', { type: 'button', class: 'annotate-btn is-primary', 'data-annotate-save': '', disabled: true }, glyphFor('save'), h('span', {}, 'Save')) as HTMLButtonElement
  const back = h('a', { class: 'annotate-btn', href: `#/f/${encodeURIComponent(id)}`, 'data-annotate-back': '' }, glyphFor('back'), h('span', {}, 'Player'))

  const toolButtons = TOOLS.map((t) => h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-tool': t.tool, 'aria-pressed': String(t.tool === tool), title: t.title }, glyphFor(t.glyph)) as HTMLButtonElement)
  const colorInput = h('input', { type: 'color', class: 'annotate-color', value: COLOR, 'data-annotate-colour': '', 'aria-label': 'Colour' }) as HTMLInputElement
  const play = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-play': '', title: 'Play or pause (Space)' }, glyphFor('play')) as HTMLButtonElement
  const clock = h('span', { class: 'annotate-clock', 'data-annotate-clock': '' }, '0:00.0')
  const autoBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-autozoom': '', title: 'Zoom on the click areas' }, glyphFor('autozoom')) as HTMLButtonElement
  const delBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-delete': '', title: 'Delete the selected item (Delete)', disabled: true }, glyphFor('trash')) as HTMLButtonElement
  const bar = h('div', { class: 'annotate-bar is-static', role: 'toolbar', 'aria-label': 'Annotation tools', 'data-annotate-toolbar': '' },
    play, clock, h('span', { class: 'annotate-sep' }), ...toolButtons, h('span', { class: 'annotate-sep' }), colorInput, autoBtn, delBtn)

  // The inspector: fixed rows, values written in place.
  const kindOut = h('span', { class: 'annotate-kind', 'data-annotate-kind': '' }, 'Nothing selected')
  const startIn = h('input', { type: 'number', step: '0.1', min: '0', 'data-annotate-start': '', disabled: true, 'aria-label': 'Start (s)' }) as HTMLInputElement
  const endIn = h('input', { type: 'number', step: '0.1', min: '0', 'data-annotate-end': '', disabled: true, 'aria-label': 'End (s)' }) as HTMLInputElement
  const textIn = h('input', { type: 'text', maxlength: '280', value: 'Text', 'data-annotate-textval': '', 'aria-label': 'Text' }) as HTMLInputElement
  const field = (label: string, el: HTMLElement): HTMLElement => h('label', { class: 'annotate-field' }, h('span', {}, label), el)
  const inspector = h('div', { class: 'annotate-inspector', 'data-annotate-inspector': '' }, kindOut, field('Start s', startIn), field('End s', endIn), field('Text', textIn))

  const lanes = h('div', { class: 'annotate-lanes', 'data-annotate-lanes': '' })
  const head = h('div', { class: 'annotate-playhead', 'data-annotate-playhead': '' })
  const timeline = h('div', { class: 'annotate-timeline', 'data-annotate-timeline': '' }, lanes, head)

  const root = h('section', { class: 'rv annotate-editor', 'data-view': 'annotate' },
    h('header', { class: 'annotate-head' }, back, title, status, saveBtn),
    bar, stage, inspector, timeline)

  const life = new AbortController()
  window.addEventListener('formrec:leave', () => life.abort(), { once: true })
  const offset = (): number => (rec ? mainOffset(rec) : 0)
  const duration = (): number => Math.max(1, rec?.durationMs ?? 1)
  const now = (): number => video.currentTime * 1000 + offset()
  const say = (text: string): void => { if (status.textContent !== text) status.textContent = text }
  const touch = (): void => { dirty = true; saveBtn.disabled = false; say('Not saved'); lanesDraw(); inspect() }
  const placeBlur = blurBoxes(blurHost)

  const geometry = (): { w: number; h: number; pic: ReturnType<typeof contentRect> } => {
    const w = screen.clientWidth, hh = screen.clientHeight
    return { w, h: hh, pic: video.videoWidth ? pictureRect(w, hh, video) : contentRect(w, hh, 16, 9) }
  }
  const draw = (): void => {
    const { w, h: hh, pic } = geometry()
    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr)
    if (canvas.height !== Math.round(hh * dpr)) canvas.height = Math.round(hh * dpr)
    const g = canvas.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, hh)
    const ms = now()
    const view = viewAt(items, ms)
    applyZoom(video, { x: 0, y: 0, w, h: hh }, pic, view)
    paint(g, items, ms, pic, view, { selected })
    placeBlur(items, ms, pic, view)
    const text = stamp(ms)
    if (clock.textContent !== text) clock.textContent = text
    head.style.transform = `translateX(${(ms / duration()) * timeline.clientWidth}px)`
  }
  let raf = 0
  const loop = (): void => { draw(); raf = requestAnimationFrame(loop) }
  raf = requestAnimationFrame(loop)
  life.signal.addEventListener('abort', () => { cancelAnimationFrame(raf); video.pause() })

  // The timeline: one bar per item, on rows of its kind's order.
  const ROW: Record<Item['kind'], number> = { zoom: 0, blur: 1, text: 2, box: 3, arrow: 3, highlight: 3, stroke: 4, click: 5, confetti: 5 }
  const lanesDraw = (): void => {
    const bars = items.map((i) => {
      const bar = h('div', { class: 'annotate-span', 'data-annotate-span': i.id, 'data-kind': i.kind, 'aria-selected': String(i.id === selected), title: `${i.kind} ${stamp(i.startMs)} to ${stamp(i.endMs)}` },
        h('span', { class: 'annotate-grip', 'data-grip': 'start' }), h('span', { class: 'annotate-span-label' }, i.kind === 'text' ? i.text : i.kind), h('span', { class: 'annotate-grip', 'data-grip': 'end' }))
      bar.style.left = `${(i.startMs / duration()) * 100}%`
      bar.style.width = `${Math.max(0.4, ((i.endMs - i.startMs) / duration()) * 100)}%`
      bar.style.setProperty('--annotate-row', String(ROW[i.kind]))
      return bar
    })
    lanes.replaceChildren(...bars)
  }
  const current = (): Item | undefined => items.find((i) => i.id === selected)
  const inspect = (): void => {
    const it = current()
    delBtn.disabled = !it
    startIn.disabled = endIn.disabled = !it
    kindOut.textContent = it ? `${it.kind} ${it.id}` : 'Nothing selected'
    if (it) {
      if (document.activeElement !== startIn) startIn.value = (it.startMs / 1000).toFixed(1)
      if (document.activeElement !== endIn) endIn.value = (it.endMs / 1000).toFixed(1)
      if (it.kind === 'text' && document.activeElement !== textIn) textIn.value = it.text
    } else {
      startIn.value = endIn.value = ''
    }
  }
  const select = (itemId: string | undefined): void => {
    selected = itemId
    for (const b of lanes.querySelectorAll<HTMLElement>('[data-annotate-span]')) b.setAttribute('aria-selected', String(b.dataset['annotateSpan'] === itemId))
    inspect()
  }
  const update = (next: Item): void => { items = items.map((i) => (i.id === next.id ? next : i)); touch() }
  const setTool = (t: EditTool): void => {
    tool = t
    root.dataset['tool'] = t
    for (const b of toolButtons) b.setAttribute('aria-pressed', String(b.dataset['annotateTool'] === t))
  }

  // The stage: select and move, or drag out a new item at the playhead.
  const at = (e: PointerEvent): [number, number] => {
    const box = screen.getBoundingClientRect()
    const { pic } = geometry()
    const vx = (e.clientX - box.left - pic.x) / pic.w, vy = (e.clientY - box.top - pic.y) / pic.h
    const [x, y] = unproject(viewAt(items, now()), clamp(vx, 0, 1), clamp(vy, 0, 1))
    return [clamp(x, 0, 1), clamp(y, 0, 1)]
  }
  let drag: { kind: 'move'; from: [number, number]; item: Item } | { kind: 'make'; from: [number, number]; id: string } | undefined
  canvas.addEventListener('pointerdown', (e) => {
    if (!rec) return
    const p = at(e)
    const ms = Math.round(now())
    const end = Math.min(duration(), ms + DEFAULT_MS)
    if (tool === 'select') {
      const hit = [...items].reverse().find((i) => i.kind !== 'zoom' && i.startMs <= ms && i.endMs > ms && hits(i, p[0], p[1]))
        ?? [...items].reverse().find((i) => i.kind === 'zoom' && i.startMs <= ms && i.endMs > ms)
      select(hit?.id)
      if (hit) { drag = { kind: 'move', from: p, item: hit }; capture(canvas, e) }
      return
    }
    if (end <= ms) return
    const base = { id: itemId(tool, items.length), startMs: ms, endMs: end, fadeMs: 0 }
    let made: Item | undefined
    if (tool === 'text') made = { ...base, kind: 'text', x: p[0], y: p[1], text: textIn.value.trim() || 'Text', color: '#ffffff', size: 0.045, plate: true }
    else if (tool === 'click') made = { ...base, endMs: Math.min(duration(), ms + 700), kind: 'click', x: p[0], y: p[1], button: 'left', source: 'editor', color: '#ffd400' }
    else if (tool === 'confetti') made = { ...base, endMs: Math.min(duration(), ms + 2500), kind: 'confetti', x: p[0], y: p[1], seed: ms % 100000 }
    else if (tool === 'arrow') made = { ...base, kind: 'arrow', x1: p[0], y1: p[1], x2: p[0], y2: p[1], color, width: 0.005 }
    else if (tool === 'box') made = { ...base, kind: 'box', x: p[0], y: p[1], w: 0.001, h: 0.001, color, width: 0.004, fill: false }
    else if (tool === 'highlight') made = { ...base, kind: 'highlight', x: p[0], y: p[1], w: 0.001, h: 0.001, color: '#ffd400' }
    else if (tool === 'blur') made = { ...base, kind: 'blur', x: p[0], y: p[1], w: 0.001, h: 0.001, strength: 0.6 }
    else if (tool === 'zoom') made = { ...base, kind: 'box', x: p[0], y: p[1], w: 0.001, h: 0.001, color: '#ffffff', width: 0.002, fill: true }
    if (!made || made.endMs <= made.startMs) return
    items = [...items, made]
    select(made.id)
    if (tool !== 'text' && tool !== 'click' && tool !== 'confetti') { drag = { kind: 'make', from: p, id: made.id }; capture(canvas, e) }
    touch()
  })
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return
    const p = at(e)
    if (drag.kind === 'move') {
      update(moved(drag.item, p[0] - drag.from[0], p[1] - drag.from[1]))
      return
    }
    const it = items.find((i) => i.id === (drag as { id: string }).id)
    if (!it) return
    const f = drag.from
    if (it.kind === 'arrow') update({ ...it, x2: p[0], y2: p[1] })
    else if (it.kind === 'box' || it.kind === 'highlight' || it.kind === 'blur') {
      update({ ...it, x: Math.min(f[0], p[0]), y: Math.min(f[1], p[1]), w: Math.max(0.001, Math.abs(p[0] - f[0])), h: Math.max(0.001, Math.abs(p[1] - f[1])) })
    }
  })
  const drop = (): void => {
    if (drag?.kind === 'make') {
      const it = items.find((i) => i.id === (drag as { id: string }).id)
      if (it && tool === 'zoom' && it.kind === 'box') {
        // A zoom is drawn as the area to fill the picture: its centre and the scale that makes it fit.
        const scale = clamp(1 / Math.max(it.w, it.h, 1 / 6), 1.2, 6)
        const zoom: Item = { kind: 'zoom', id: it.id.replace(/^zoom/, 'zoom'), startMs: it.startMs, endMs: it.endMs, fadeMs: 0, x: it.x + it.w / 2, y: it.y + it.h / 2, scale, easeMs: 600 }
        items = items.map((i) => (i.id === it.id ? zoom : i))
        touch()
      } else if (it && 'w' in it && (it.w < 0.01 || it.h < 0.01)) {
        items = items.filter((i) => i.id !== it.id)
        select(undefined)
        touch()
      }
    }
    drag = undefined
  }
  canvas.addEventListener('pointerup', drop)
  canvas.addEventListener('pointercancel', drop)

  // The timeline: click a bar to select it, drag it to move in time, drag an end to change its length; click empty to seek.
  let span: { id: string; grip: string | undefined; x0: number; item: Item } | undefined
  timeline.addEventListener('pointerdown', (e) => {
    const bar = (e.target as HTMLElement).closest<HTMLElement>('[data-annotate-span]')
    if (!bar) {
      const box = timeline.getBoundingClientRect()
      seek(((e.clientX - box.left) / box.width) * duration())
      return
    }
    const it = items.find((i) => i.id === bar.dataset['annotateSpan'])
    if (!it) return
    select(it.id)
    span = { id: it.id, grip: (e.target as HTMLElement).closest<HTMLElement>('[data-grip]')?.dataset['grip'], x0: e.clientX, item: it }
    capture(timeline, e)
  })
  timeline.addEventListener('pointermove', (e) => {
    if (!span) return
    const d = Math.round(((e.clientX - span.x0) / timeline.clientWidth) * duration())
    const it = span.item
    const len = it.endMs - it.startMs
    let next: Item
    if (span.grip === 'start') next = { ...it, startMs: clamp(it.startMs + d, 0, it.endMs - 100) }
    else if (span.grip === 'end') next = { ...it, endMs: clamp(it.endMs + d, it.startMs + 100, duration()) }
    else {
      const s = clamp(it.startMs + d, 0, Math.max(0, duration() - len))
      next = { ...it, startMs: s, endMs: s + len, ...(it.kind === 'click' || it.kind === 'confetti' ? {} : {}) }
    }
    items = items.map((i) => (i.id === next.id ? next : i))
    const el = lanes.querySelector<HTMLElement>(`[data-annotate-span="${CSS.escape(next.id)}"]`)
    if (el) {
      el.style.left = `${(next.startMs / duration()) * 100}%`
      el.style.width = `${Math.max(0.4, ((next.endMs - next.startMs) / duration()) * 100)}%`
    }
    dirty = true
    saveBtn.disabled = false
    say('Not saved')
    inspect()
  })
  timeline.addEventListener('pointerup', () => { span = undefined })

  const seek = (ms: number): void => { video.currentTime = clamp(ms - offset(), 0, duration()) / 1000 }
  const remove = (): void => {
    if (!selected) return
    items = items.filter((i) => i.id !== selected)
    select(undefined)
    touch()
  }
  const toggle = (): void => {
    if (video.paused) void video.play().catch(() => undefined)
    else video.pause()
  }
  video.addEventListener('play', () => play.replaceChildren(glyphFor('pause')))
  video.addEventListener('pause', () => play.replaceChildren(glyphFor('play')))

  bar.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (!b) return
    if (b === play) toggle()
    else if (b === delBtn) remove()
    else if (b === autoBtn) {
      const made = autoZoom(items).filter((z) => !items.some((i) => i.id === z.id))
      if (made.length === 0) { say('No clicks to zoom on'); return }
      items = [...items, ...made]
      touch()
      say(`Not saved: ${made.length} zooms added`)
    } else if (b.dataset['annotateTool']) setTool(b.dataset['annotateTool'] as EditTool)
  })
  colorInput.addEventListener('input', () => {
    color = colorInput.value.toLowerCase()
    const it = current()
    if (it && 'color' in it && it.kind !== 'click') update({ ...it, color } as Item)
  })
  const times = (): void => {
    const it = current()
    if (!it) return
    const s = Math.round(Number(startIn.value) * 1000), en = Math.round(Number(endIn.value) * 1000)
    if (Number.isFinite(s) && Number.isFinite(en) && en > s && s >= 0) update({ ...it, startMs: s, endMs: Math.min(en, duration()) })
  }
  startIn.addEventListener('change', times)
  endIn.addEventListener('change', times)
  textIn.addEventListener('input', () => {
    const it = current()
    const text = textIn.value.trim()
    if (it?.kind === 'text' && text) update({ ...it, text })
  })
  document.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return
    const key = e.key.toLowerCase()
    if (key === ' ') { e.preventDefault(); toggle() }
    else if (key === 'delete' || key === 'backspace') { if (selected) { e.preventDefault(); remove() } }
    else if (KEYS[key]) setTool(KEYS[key]!)
  }, { signal: life.signal })
  window.addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault() }, { signal: life.signal })

  saveBtn.addEventListener('click', () => {
    saveBtn.disabled = true
    say('Saving')
    annotateApi.put(id, items).then((track) => {
      items = track.items
      dirty = false
      lanesDraw()
      say(`Saved ${items.length} ${items.length === 1 ? 'item' : 'items'}`)
    }, (error: Error) => { saveBtn.disabled = false; say(`Not saved: ${error.message}`) })
  })

  void Promise.all([api.get(id), annotateApi.get(id)]).then(([r, track]) => {
    if (life.signal.aborted) return
    rec = r
    items = track.items
    title.textContent = `Annotate: ${r.title}`
    video.src = api.media(id, r.video ?? 'video.webm')
    lanesDraw()
    say(`${items.length} ${items.length === 1 ? 'item' : 'items'}`)
  }, (error: Error) => say(error.message))
  setTool('select')
  return root
}
