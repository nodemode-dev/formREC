/**
 * The interactive demo player, one file for every place a demo is shown: the app (#/interactive/:id), the share page
 * (/i/:shareId, served as /s/interactive-view.js), the embed (?embed=1) and the exported demo.html (this file's text
 * is inlined there, so it imports nothing and works from file://).
 *
 * The page gives it a root whose stage already holds an <svg class="iv-ratio"> spacer with the picture's size, so the
 * first frame has its final shape; this file only fills it. Every step's picture is an <img> with its width and
 * height, stacked in the stage and switched with a data-active attribute (no picture is swapped, nothing reloads);
 * the hotspot is an SVG rectangle in the picture's pixels, moved with attributes; Back, Next, the keys and the
 * progress line change attributes, one custom property and text that is already there. Nothing is rebuilt per step.
 * Keys: Right, Space and Enter go forward; Left and Backspace back; Home and End jump (the scroll keys stay the page's).
 */
export interface ViewHotspot { x: number; y: number; width: number; height: number }
export interface ViewStep { id: string; title: string; text: string; image: string; hotspot?: ViewHotspot }
export interface ViewEnd { title: string; text: string; cta?: { label: string; url: string } }
export interface ViewTranslation { title: string; steps: Record<string, { title: string; text: string }>; end?: { title: string; text: string; cta?: string } }
export interface ViewDemo {
  title: string; picture: { width: number; height: number }; steps: ViewStep[]; end?: ViewEnd
  /** The languages offered besides the original, and the words in each (steps that are shown only). */
  langs?: string[]; translations?: Record<string, ViewTranslation>
}
export type DemoVia = 'next' | 'hotspot' | 'key' | 'back' | 'jump'
/** What the page may report about a visit: the player calls this and knows nothing of where it goes. */
export interface DemoEvent { type: 'demo-view' | 'demo-step' | 'demo-cta' | 'demo-done'; step?: string; via?: DemoVia }

export interface MountOptions {
  /** A viewer's actions, for the share page only; the app's preview and the exported page leave it out and report nothing. */
  report?(event: DemoEvent): void
  /** The language to open in (a key of demo.translations); anything else opens the original. */
  lang?: string
  /** The viewer chose a language ('' is the original). */
  onLang?(code: string): void
  /** Where a step's picture is. */
  imageUrl(step: ViewStep): string
  /** Keys work anywhere on the page (the standalone pages), not only while the demo has focus. */
  globalKeys?: boolean
  /** The app's editor: the hotspot can be dragged and resized instead of advancing. */
  editable?: { onHotspot(stepId: string, hotspot: ViewHotspot): void }
  onStep?(index: number, step: ViewStep | undefined): void
  startAt?: number
}

export interface DemoHandle {
  go(index: number): void
  index(): number
  /** Replace the demo (after an edit): pictures already there stay, the rest follow; nothing is rebuilt. */
  setDemo(demo: ViewDemo): void
  setHotspot(stepId: string, hotspot: ViewHotspot | null): void
  destroy(): void
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  node.append(...kids)
  return node
}

function svgEl(tag: string, attrs: Record<string, string> = {}): SVGElement {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

function arrow(direction: 'back' | 'next'): SVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })
  svg.append(svgEl('path', { d: direction === 'back' ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6' }))
  return svg
}

function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text
}

function httpLink(url: string): string | undefined {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined
  } catch {
    return undefined
  }
}

const TYPING = /^(input|textarea|select)$/i

export function mountDemo(root: HTMLElement, initial: ViewDemo, opts: MountOptions): DemoHandle {
  let demo = initial
  let index = Math.max(0, Math.min(opts.startAt ?? 0, initial.steps.length - 1))
  const { width: W, height: H } = initial.picture
  root.classList.add('iv')
  root.setAttribute('data-iv-root', '')
  root.setAttribute('tabindex', '0')
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', 'Interactive demo')

  let stage = root.querySelector<HTMLElement>('.iv-stage')
  if (!stage) {
    stage = el('div', { class: 'iv-stage' }, svgEl('svg', { class: 'iv-ratio', viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true' }))
    root.prepend(stage)
  }
  stage.setAttribute('data-iv-stage', '')
  const images = el('div', { class: 'iv-images' })
  const over = svgEl('svg', { class: 'iv-over', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'data-iv-over': '' })
  const hot = svgEl('rect', { class: 'iv-hot', 'data-iv-hotspot': '', 'data-iv-has': 'false', x: '0', y: '0', width: '1', height: '1', rx: '4' })
  const grip = svgEl('rect', { class: 'iv-grip', 'data-iv-grip': '', width: '12', height: '12', rx: '2' })
  over.append(hot)
  if (opts.editable) over.append(grip)
  const endCard = el('div', { class: 'iv-end', 'data-iv-end': '', hidden: '' })
  const endTitle = el('h2', { class: 'iv-end-title' })
  const endText = el('p', { class: 'iv-end-text' })
  const endLink = el('a', { class: 'btn iv-cta', 'data-iv-cta': '', target: '_blank', rel: 'noopener noreferrer', hidden: '' })
  endCard.append(endTitle, endText, endLink)
  stage.append(images, over, endCard)

  const calloutTitle = el('h2', { class: 'iv-callout-title', 'data-iv-title': '' })
  const calloutText = el('p', { class: 'iv-callout-text', 'data-iv-text': '' })
  const callout = el('div', { class: 'iv-callout', 'data-iv-callout': '', 'aria-live': 'polite' }, calloutTitle, calloutText)
  const back = el('button', { type: 'button', class: 'btn iv-btn', 'data-iv-back': '', 'aria-label': 'Back' }, arrow('back'), el('span', {}, 'Back'))
  const next = el('button', { type: 'button', class: 'btn iv-btn iv-next', 'data-iv-next': '', 'aria-label': 'Next' }, el('span', {}, 'Next'), arrow('next'))
  const fill = el('span', { class: 'iv-fill' })
  const progress = el('div', { class: 'iv-progress', 'data-iv-progress': '', role: 'progressbar', 'aria-label': 'Progress', 'aria-valuemin': '0' }, fill)
  const count = el('span', { class: 'iv-count', 'data-iv-count': '' })
  const bar = el('div', { class: 'iv-bar', 'data-iv-bar': '' }, back, progress, count, next)
  root.append(callout, bar)

  // Languages: the original and the translations the page carries. The choice is a select in the bar, present from the
  // first frame the bar is; words change in place.
  const picked = (code: string | undefined): string | undefined => (code && demo.translations && Object.hasOwn(demo.translations, code) ? code : undefined)
  let lang = picked(opts.lang)
  const tr = (): ViewTranslation | undefined => (lang ? demo.translations?.[lang] : undefined)
  const stepWords = (s: ViewStep): { title: string; text: string } => tr()?.steps[s.id] ?? s
  const endWords = (): ViewEnd | undefined => {
    const e = demo.end
    if (!e) return undefined
    const t = tr()?.end
    return { title: t?.title ?? e.title, text: t?.text ?? e.text, ...(e.cta ? { cta: { label: t?.cta ?? e.cta.label, url: e.cta.url } } : {}) }
  }
  const names = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : undefined
  const langName = (code: string): string => {
    try { return names?.of(code) ?? code } catch { return code }
  }
  const picker = el('select', { class: 'iv-lang', 'data-iv-lang': '', 'aria-label': 'Language' })
  const syncLangs = (): void => {
    const codes = (demo.langs ?? []).filter((c) => demo.translations && Object.hasOwn(demo.translations, c))
    if (lang && !picked(lang)) lang = undefined
    const want = ['', ...codes]
    const have = Array.from(picker.options).map((o) => o.value)
    if (want.join('|') !== have.join('|')) {
      picker.replaceChildren(...want.map((c) => el('option', { value: c }, c === '' ? 'Original' : langName(c))))
    }
    picker.value = lang ?? ''
    if (codes.length > 0) {
      if (!picker.isConnected) bar.append(picker)
      bar.setAttribute('data-iv-langs', 'true')
    } else {
      picker.remove()
      bar.removeAttribute('data-iv-langs')
    }
  }
  const pageWords = (): void => {
    const doc = root.ownerDocument
    const heading = doc.querySelector('[data-iv-page-title]')
    const title = lang ? (demo.translations?.[lang]?.title ?? demo.title) : demo.title
    if (!heading) return
    setText(heading, title)
    if (doc.title !== title) doc.title = title
    doc.documentElement.setAttribute('lang', lang ?? 'en')
  }

  // What a viewer does, told to the page (the share page sends it to the share server; the app and the zip do not).
  const tell = (e: DemoEvent): void => { opts.report?.(e) }
  let toldEnd = false

  const pictures = new Map<string, HTMLImageElement>()
  const wantImage = (img: HTMLImageElement, step: ViewStep): void => {
    if (!img.getAttribute('src')) img.setAttribute('src', opts.imageUrl(step))
  }

  const syncImages = (): void => {
    const ids = new Set(demo.steps.map((s) => s.id))
    for (const [id, img] of pictures) {
      if (!ids.has(id)) {
        img.remove()
        pictures.delete(id)
      }
    }
    for (const step of demo.steps) {
      if (pictures.has(step.id)) continue
      const img = el('img', { class: 'iv-img', width: String(W), height: String(H), alt: stepWords(step).title, decoding: 'async', draggable: 'false' })
      img.setAttribute('data-step', step.id)
      pictures.set(step.id, img)
      images.append(img)
    }
  }

  let current: ViewStep | undefined
  const layoutGrip = (): void => {
    if (!opts.editable) return
    const box = over.getBoundingClientRect()
    const k = box.width > 0 ? W / box.width : 1
    const size = 14 * k
    grip.setAttribute('width', String(size))
    grip.setAttribute('height', String(size))
    const x = Number(hot.getAttribute('x')) + Number(hot.getAttribute('width')) - size / 2
    const y = Number(hot.getAttribute('y')) + Number(hot.getAttribute('height')) - size / 2
    grip.setAttribute('x', String(x))
    grip.setAttribute('y', String(y))
  }

  const showHotspot = (h: ViewHotspot | undefined): void => {
    hot.setAttribute('data-iv-has', h ? 'true' : 'false')
    grip.setAttribute('data-iv-has', h ? 'true' : 'false')
    if (!h) return
    hot.setAttribute('x', String(h.x))
    hot.setAttribute('y', String(h.y))
    hot.setAttribute('width', String(h.width))
    hot.setAttribute('height', String(h.height))
    layoutGrip()
  }

  const total = (): number => demo.steps.length + (demo.end ? 1 : 0)

  const render = (): void => {
    const onEnd = Boolean(demo.end) && index >= demo.steps.length
    current = onEnd ? undefined : demo.steps[index]
    for (const [id, img] of pictures) {
      const active = current?.id === id || (onEnd && id === demo.steps[demo.steps.length - 1]?.id)
      if (active) img.setAttribute('data-active', '')
      else img.removeAttribute('data-active')
    }
    // Pictures near the current step are fetched now; the rest wait.
    for (let i = Math.max(0, index - 1); i <= Math.min(demo.steps.length - 1, index + 2); i++) {
      const step = demo.steps[i]
      const img = step ? pictures.get(step.id) : undefined
      if (step && img) wantImage(img, step)
    }
    showHotspot(onEnd ? undefined : current?.hotspot)
    root.setAttribute('data-iv-state', onEnd ? 'end' : 'step')
    root.setAttribute('data-iv-index', String(index))
    const end_ = endWords()
    if (onEnd && end_) {
      endCard.removeAttribute('hidden')
      setText(endTitle, end_.title)
      setText(endText, end_.text)
      const href = end_.cta ? httpLink(end_.cta.url) : undefined
      if (end_.cta && href) {
        endLink.setAttribute('href', href)
        setText(endLink, end_.cta.label)
        endLink.removeAttribute('hidden')
      } else endLink.setAttribute('hidden', '')
      setText(calloutTitle, end_.title)
      setText(calloutText, end_.text)
    } else {
      endCard.setAttribute('hidden', '')
      const words = current ? stepWords(current) : undefined
      setText(calloutTitle, words?.title ?? '')
      setText(calloutText, words?.text ?? '')
    }
    const n = total()
    fill.style.setProperty('--iv-p', String(n === 0 ? 0 : (index + 1) / n))
    progress.setAttribute('aria-valuemax', String(n))
    progress.setAttribute('aria-valuenow', String(index + 1))
    setText(count, onEnd ? 'Done' : `${index + 1} / ${demo.steps.length}`)
    if (index <= 0) back.setAttribute('disabled', '')
    else back.removeAttribute('disabled')
    if (index >= n - 1) next.setAttribute('disabled', '')
    else next.removeAttribute('disabled')
    opts.onStep?.(index, current)
  }

  const go = (to: number): void => {
    const clamped = Math.max(0, Math.min(to, total() - 1))
    if (clamped === index && current !== undefined) return
    index = clamped
    render()
  }

  // A move the viewer made: the same as go, and told to the page (which step, and with what).
  const travel = (to: number, via: DemoVia): void => {
    const before = index
    go(to)
    if (index === before) return
    const atEnd = demo.end ? index >= demo.steps.length : index === demo.steps.length - 1
    if (current) tell({ type: 'demo-step', step: current.id, via })
    // The end card has no step of its own: the first arrival there says how the viewer left the last step.
    if (atEnd && !toldEnd) {
      toldEnd = true
      tell(current ? { type: 'demo-done' } : { type: 'demo-done', via })
    }
  }

  back.addEventListener('click', () => travel(index - 1, 'back'))
  next.addEventListener('click', () => travel(index + 1, 'next'))
  hot.addEventListener('click', () => { if (!opts.editable) travel(index + 1, 'hotspot') })
  endLink.addEventListener('click', () => tell({ type: 'demo-cta' }))
  picker.addEventListener('change', () => {
    lang = picked(picker.value || undefined)
    pageWords()
    for (const [id, img] of pictures) {
      const step = demo.steps.find((s) => s.id === id)
      if (step) img.setAttribute('alt', stepWords(step).title)
    }
    render()
    opts.onLang?.(lang ?? '')
  })

  const onKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
    const target = e.target as Element | null
    if (target && (TYPING.test(target.tagName) || (target as HTMLElement).isContentEditable)) return
    const onButton = target?.tagName === 'BUTTON' || target?.tagName === 'A'
    let to: number | undefined
    let via: DemoVia = 'key'
    if (e.key === 'ArrowRight') to = index + 1
    else if (e.key === 'ArrowLeft' || e.key === 'Backspace') { to = index - 1; via = 'back' }
    else if ((e.key === ' ' || e.key === 'Enter') && !onButton) to = index + 1
    else if (e.key === 'Home') { to = 0; via = 'jump' }
    else if (e.key === 'End') { to = total() - 1; via = 'jump' }
    if (to === undefined) return
    e.preventDefault()
    travel(to, via)
  }
  const keyTarget: EventTarget = opts.globalKeys ? root.ownerDocument : root
  keyTarget.addEventListener('keydown', onKey as EventListener)

  // The editor's drag: move the hotspot, or resize it from the grip; one change is sent when the pointer lets go.
  let drag: { mode: 'move' | 'size'; from: { x: number; y: number }; start: ViewHotspot } | undefined
  const point = (e: PointerEvent): { x: number; y: number } => {
    const box = over.getBoundingClientRect()
    return { x: ((e.clientX - box.left) * W) / (box.width || 1), y: ((e.clientY - box.top) * H) / (box.height || 1) }
  }
  const readHot = (): ViewHotspot => ({ x: Number(hot.getAttribute('x')), y: Number(hot.getAttribute('y')), width: Number(hot.getAttribute('width')), height: Number(hot.getAttribute('height')) })
  const begin = (mode: 'move' | 'size') => (e: Event): void => {
    const pe = e as PointerEvent
    if (!opts.editable) return
    pe.preventDefault();
    (pe.currentTarget as Element).setPointerCapture(pe.pointerId)
    drag = { mode, from: point(pe), start: readHot() }
  }
  const move = (e: Event): void => {
    if (!drag) return
    const p = point(e as PointerEvent)
    const dx = p.x - drag.from.x
    const dy = p.y - drag.from.y
    const s = drag.start
    const next: ViewHotspot = drag.mode === 'move'
      ? { x: Math.min(Math.max(0, s.x + dx), W - s.width), y: Math.min(Math.max(0, s.y + dy), H - s.height), width: s.width, height: s.height }
      : { x: s.x, y: s.y, width: Math.min(Math.max(4, s.width + dx), W - s.x), height: Math.min(Math.max(4, s.height + dy), H - s.y) }
    showHotspot(next)
  }
  const end = (e: Event): void => {
    if (!drag) return
    const pe = e as PointerEvent
    try { (pe.currentTarget as Element).releasePointerCapture(pe.pointerId) } catch { /* already released */ }
    drag = undefined
    if (current) opts.editable?.onHotspot(current.id, readHot())
  }
  for (const [target, mode] of [[hot, 'move'], [grip, 'size']] as const) {
    target.addEventListener('pointerdown', begin(mode))
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }
  const resizer = typeof ResizeObserver === 'function' ? new ResizeObserver(layoutGrip) : undefined
  resizer?.observe(over as unknown as Element)

  syncImages()
  syncLangs()
  pageWords()
  render()
  const first = demo.steps[index]
  if (first) tell({ type: 'demo-view', step: first.id })

  return {
    go,
    index: () => index,
    setDemo(next_) {
      const id = current?.id
      demo = next_
      syncImages()
      syncLangs()
      pageWords()
      const at = id ? demo.steps.findIndex((s) => s.id === id) : -1
      index = Math.max(0, Math.min(at >= 0 ? at : index, total() - 1))
      current = undefined
      render()
    },
    setHotspot(stepId, hotspot) {
      const step = demo.steps.find((s) => s.id === stepId)
      if (!step) return
      if (hotspot) step.hotspot = hotspot
      else delete step.hotspot
      if (current?.id === stepId) showHotspot(hotspot ?? undefined)
    },
    destroy() {
      keyTarget.removeEventListener('keydown', onKey as EventListener)
      resizer?.disconnect()
    },
  }
}

interface PageBoot { demo: ViewDemo; images: string; embed?: boolean; lang?: string; events?: string }

/** A random id for this visit, the way the share page makes one for a video. */
function visitId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Reports to the share server's events address, and only when the page was given one: the exported page has none, so it
 * sends nothing anywhere. A failed send is dropped (a viewer's demo never waits on it).
 */
function reporter(events: string | undefined, startedAt: number): ((e: DemoEvent) => void) | undefined {
  if (!events) return undefined
  const visit = visitId()
  return (e) => {
    const body = JSON.stringify({ type: e.type, visit, atMs: Math.round(performance.now() - startedAt), ...(e.step ? { step: e.step } : {}), ...(e.via ? { via: e.via } : {}) })
    void fetch(events, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true, credentials: 'same-origin' }).catch(() => undefined)
  }
}

/** The standalone pages (the share page and demo.html) carry their demo as JSON in a script element. */
export function bootFromPage(doc: Document = document): DemoHandle | undefined {
  const script = doc.querySelector<HTMLScriptElement>('script[data-iv-boot]')
  const root = doc.querySelector<HTMLElement>('[data-iv-root]')
  if (!script || !root) return undefined
  const boot = JSON.parse(script.textContent ?? '{}') as PageBoot
  const asked = boot.lang ?? new URLSearchParams(doc.defaultView?.location.search ?? '').get('lang') ?? undefined
  const report = reporter(boot.events, performance.now())
  const handle = mountDemo(root, boot.demo, {
    imageUrl: (s) => `${boot.images}${s.image}`,
    globalKeys: true,
    ...(asked ? { lang: asked } : {}),
    ...(report ? { report } : {}),
    onLang: (code) => {
      const url = new URL(doc.defaultView!.location.href)
      if (code) url.searchParams.set('lang', code)
      else url.searchParams.delete('lang')
      try { doc.defaultView!.history.replaceState(null, '', url) } catch { /* a page with no history to change (file://) keeps its address */ }
    },
  })
  root.focus({ preventScroll: true })
  return handle
}

if (typeof document !== 'undefined' && document.querySelector('script[data-iv-boot]')) bootFromPage()
