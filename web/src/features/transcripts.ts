/**
 * The transcripts feature's client: the player's Transcript panel (search, click a word to seek, follows playback,
 * copy, download TXT/SRT/VTT, correct words, import or paste, transcribe, translate), the captions layer over the
 * picture (on/off, styles, drag, translated), skip silences while watching, a CC action in the header, and Settings,
 * Transcripts. Everything is drawn in the view's first frame into reserved space; data fills it in place.
 */
import { authHeaders } from '../api.js'
import { h } from '../dom.js'
import { button, icon, relabel, toggle } from '../view-kit.js'
import { playerActions, playerLayers, playerPanels, settingsSections, type PlayerContext } from './registry.js'
import {
  activeAt, CAPTION_STYLES, clampPosition, correctWords, findWords, plainText, readPrefs, skipTarget, stamp, transcriptFromVtt,
  wordsBySegment, type CaptionStyle, type Segment, type Transcript, type ViewerPrefs, type Word,
} from './transcripts-logic.js'

const PREFS_KEY = 'formrec.transcripts'
const STYLE_LABEL: Record<CaptionStyle, string> = { classic: 'Classic', color: 'Colour', outline: 'Outline', large: 'Large' }

interface Job { state: 'queued' | 'running' | 'done' | 'error'; progress: number; message: string }
interface Status {
  engine: { name: string; available: boolean; path?: string }
  ffmpeg: { available: boolean }
  models: { name: 'tiny' | 'base'; bytes: number; present: boolean; job: Job | null }[]
  settings: { auto: boolean; model: 'tiny' | 'base'; language: string }
  languages: [string, string][]
  translator: { configured: boolean }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `request failed (${res.status})`)
  return json
}

const base = (id: string): string => `/api/transcripts/${encodeURIComponent(id)}`

function savePrefs(p: ViewerPrefs): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)) } catch { /* private mode: prefs last for this view */ }
}

function loadPrefs(): ViewerPrefs {
  try { return readPrefs(localStorage.getItem(PREFS_KEY)) } catch { return readPrefs(null) }
}

/** What one player view shares between the panel, the layer and the action. */
class State {
  t: Transcript | null = null
  hidden = false
  prefs = loadPrefs()
  status: Status | null = null
  private listeners: (() => void)[] = []
  private prefListeners: (() => void)[] = []
  constructor(readonly ctx: PlayerContext) {}
  onData(fn: () => void): void { this.listeners.push(fn) }
  onPrefs(fn: () => void): void { this.prefListeners.push(fn) }
  set(t: Transcript | null): void {
    this.t = t
    for (const fn of this.listeners) fn()
  }
  setPrefs(patch: Partial<ViewerPrefs>): void {
    this.prefs = { ...this.prefs, ...patch }
    savePrefs(this.prefs)
    for (const fn of this.prefListeners) fn()
  }
  /** The segments captions show: the chosen translation, or the transcript's own. */
  segments(): Segment[] {
    const t = this.t
    if (!t) return []
    const lang = this.prefs.language
    return lang && lang !== t.language && t.translations?.[lang] ? t.translations[lang]! : t.segments
  }
  translated(): boolean {
    const t = this.t
    return Boolean(t && this.prefs.language && this.prefs.language !== t.language && t.translations?.[this.prefs.language])
  }
}

const states = new WeakMap<PlayerContext, State>()

/** One state per player view, loaded once: the library's transcript, or a demo's captions read as one. */
function stateOf(ctx: PlayerContext): State {
  let s = states.get(ctx)
  if (s) return s
  const state = new State(ctx)
  states.set(ctx, state)
  s = state
  queueMicrotask(() => void load(state))
  if (!ctx.demo) void call<Status>('/api/transcripts/status').then((st) => { state.status = st; state.set(state.t) }, () => undefined)
  // Skip silences: jump over a long pause as playback reaches it.
  ctx.onTime((ms) => {
    if (!state.prefs.skip || !state.t?.silences?.length) return
    const to = skipTarget(state.t.silences, ms)
    if (to !== undefined && !ctx.signal.aborted) ctx.seek(to)
  })
  return s
}

async function load(state: State): Promise<void> {
  const { ctx } = state
  try {
    if (ctx.demo) {
      const res = await fetch(ctx.src('captions.vtt'), { signal: ctx.signal })
      state.set(res.ok ? transcriptFromVtt(await res.text()) : null)
      return
    }
    const got = await call<{ transcript: Transcript | null; job: Job | null; hidden: boolean }>(base(ctx.rec.id))
    state.hidden = got.hidden
    state.set(got.transcript)
    if (got.job && (got.job.state === 'queued' || got.job.state === 'running')) void follow(state)
  } catch {
    if (!ctx.signal.aborted) state.set(null)
  }
}

/** While a transcription runs, poll its job; the panel's status line shows the progress. */
const progressListeners = new WeakMap<State, (job: Job | null, error?: string) => void>()
async function follow(state: State): Promise<void> {
  const { ctx } = state
  const show = progressListeners.get(state)
  for (;;) {
    if (ctx.signal.aborted) return
    const job = await call<Job | null>(`${base(ctx.rec.id)}/job`).catch(() => null)
    show?.(job)
    if (!job || job.state === 'done' || job.state === 'error') break
    await new Promise((r) => setTimeout(r, 700))
  }
  await load(state)
}

/* The captions layer: a fixed box over the picture (it never resizes, so nothing moves), lines drawn inside it. */
function captionsLayer(ctx: PlayerContext): HTMLElement {
  const state = stateOf(ctx)
  const line = h('span', { class: 'tx-cap-line', 'data-transcripts-caption-line': '' })
  const box = h('div', { class: 'tx-cap', 'data-transcripts-captions': '', 'aria-live': 'off', title: 'Drag to move the captions' }, line)
  let shown = -2
  let segs: Segment[] = []
  let wordEls: HTMLElement[] = []
  let words: Word[] = []
  const place = (): void => {
    box.style.setProperty('--tx-x', `${state.prefs.x * 100}%`)
    box.style.setProperty('--tx-y', `${state.prefs.y * 100}%`)
    box.dataset['style'] = state.prefs.style
    box.hidden = !state.prefs.captions || !state.t
  }
  const draw = (ms: number): void => {
    const i = activeAt(segs, ms, 400)
    if (i !== shown) {
      shown = i
      const seg = segs[i]
      if (!seg) {
        line.replaceChildren()
        wordEls = []
        words = []
      } else if (!state.translated() && state.t) {
        // The transcript's own words, so the colour style can light the one being said.
        words = state.t.words.filter((w) => w.startMs >= seg.startMs - 1 && w.startMs < seg.endMs)
        wordEls = words.map((w) => h('span', { class: 'tx-cap-word' }, w.text))
        const parts: Node[] = []
        if (seg.speaker) parts.push(h('span', { class: 'tx-cap-who' }, `${seg.speaker}: `))
        wordEls.forEach((el, k) => { if (k > 0) parts.push(document.createTextNode(' ')); parts.push(el) })
        line.replaceChildren(...parts)
      } else {
        words = []
        wordEls = []
        line.replaceChildren(seg.text)
      }
    }
    const now = activeAt(words, ms, 0)
    wordEls.forEach((el, k) => { const on = k === now; if (el.classList.contains('is-now') !== on) el.classList.toggle('is-now', on) })
  }
  // The browser's own caption track gives way to these from the first frame (turning it off later would move its cue
  // boxes); it comes back only for a recording that has captions.vtt but no transcript.
  const native = (on: boolean): void => {
    for (const track of Array.from(ctx.video?.textTracks ?? [])) if (track.kind === 'captions') track.mode = on ? 'showing' : 'disabled'
  }
  native(false)
  const reset = (): void => {
    segs = state.segments()
    shown = -2
    place()
    native(!state.t && state.prefs.captions)
    draw(ctx.now())
  }
  state.onData(reset)
  state.onPrefs(reset)
  ctx.onTime(draw)
  place()
  // Drag to move: the position is kept as fractions of the stage, so it holds at every size.
  box.addEventListener('pointerdown', (e) => {
    const stage = ctx.stage.getBoundingClientRect()
    if (stage.width === 0) return
    e.preventDefault()
    box.setPointerCapture(e.pointerId)
    box.classList.add('is-dragging')
    const move = (ev: PointerEvent): void => {
      const p = clampPosition((ev.clientX - stage.left) / stage.width, (ev.clientY - stage.top) / stage.height)
      box.style.setProperty('--tx-x', `${p.x * 100}%`)
      box.style.setProperty('--tx-y', `${p.y * 100}%`)
      state.prefs = { ...state.prefs, ...p }
    }
    const up = (): void => {
      box.classList.remove('is-dragging')
      box.removeEventListener('pointermove', move)
      savePrefs(state.prefs)
    }
    box.addEventListener('pointermove', move)
    box.addEventListener('pointerup', up, { once: true })
    box.addEventListener('pointercancel', up, { once: true })
  })
  return box
}

/* The CC action: captions on and off, beside the player's other actions. */
function ccAction(ctx: PlayerContext): HTMLElement {
  const state = stateOf(ctx)
  const btn = h('button', { type: 'button', class: 'rv-btn rv-ghost tx-cc', 'data-transcripts-cc': '', 'aria-pressed': String(state.prefs.captions), title: 'Captions' },
    h('span', { class: 'tx-cc-mark', 'aria-hidden': 'true' }, 'CC'), h('span', { class: 'rv-label' }, 'Captions')) as HTMLButtonElement
  btn.addEventListener('click', () => state.setPrefs({ captions: !state.prefs.captions }))
  state.onPrefs(() => btn.setAttribute('aria-pressed', String(state.prefs.captions)))
  return btn
}

/** Two sheets: an inline currentColor SVG (view-kit has no copy shape). */
function copyIcon(): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '14', height: '14', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'rv-icon' })) svg.setAttribute(k, v)
  const rect = document.createElementNS(NS, 'rect')
  for (const [k, v] of Object.entries({ x: '8', y: '8', width: '12', height: '12', rx: '2' })) rect.setAttribute(k, v)
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2')
  svg.append(rect, path)
  return svg
}

function select(attrs: Record<string, string>, options: [string, string][], value: string): HTMLSelectElement {
  const el = h('select', attrs, ...options.map(([v, label]) => h('option', { value: v }, label))) as HTMLSelectElement
  el.value = value
  return el
}

/* The Transcript panel. */
function transcriptPanel(ctx: PlayerContext): HTMLElement {
  const state = stateOf(ctx)
  const live = !ctx.demo
  const id = ctx.rec.id

  // Row 1: search, copy, downloads.
  const search = h('input', { type: 'search', class: 'tx-search', placeholder: 'Search the transcript', 'aria-label': 'Search the transcript', 'data-transcripts-search': '' }) as HTMLInputElement
  const count = h('span', { class: 'rv-count tx-count', 'data-transcripts-count': '' }, '0')
  const copy = h('button', { type: 'button', class: 'rv-iconbtn', title: 'Copy the transcript', 'aria-label': 'Copy the transcript', 'data-transcripts-copy': '' }, copyIcon()) as HTMLButtonElement
  const file = (name: string): string => (ctx.demo ? ctx.src('captions.vtt') : ctx.src(name))
  const dl = (fmt: string, label: string): HTMLElement =>
    h('a', { class: 'rv-menu-item', role: 'menuitem', href: file(`transcript.${fmt}`), download: `${id}.${fmt}`, 'data-transcripts-download': fmt }, label)
  const tDl = h('a', { class: 'rv-menu-item', role: 'menuitem', href: '#', download: '', 'data-transcripts-download': 'translated', hidden: true }, 'Translated captions (SRT)')
  const downloads = h('details', { class: 'rv-more tx-dl', 'data-transcripts-downloads': '' },
    h('summary', { class: 'rv-iconbtn', title: 'Download the transcript or captions', 'aria-label': 'Download the transcript or captions' }, icon('download', 14)),
    h('div', { class: 'rv-menu', role: 'menu' }, ...(ctx.demo ? [dl('vtt', 'Captions (VTT)')] : [dl('txt', 'Transcript (TXT)'), dl('srt', 'Captions (SRT)'), dl('vtt', 'Captions (VTT)'), tDl])))

  // Row 2: captions style, language, skip silences.
  const style = select({ 'aria-label': 'Caption style', 'data-transcripts-style': '', class: 'tx-sel' }, CAPTION_STYLES.map((s) => [s, STYLE_LABEL[s]]), state.prefs.style)
  const lang = select({ 'aria-label': 'Caption language', 'data-transcripts-language': '', class: 'tx-sel' }, [['', 'Original language']], state.prefs.language)
  const skipInput = h('input', { 'aria-label': 'Skip silences', 'data-transcripts-skip': '' }) as HTMLInputElement
  const skip = h('label', { class: 'tx-skip', title: 'Jump over long pauses while watching' }, toggle(skipInput), h('span', {}, 'Skip silences'))
  skipInput.checked = state.prefs.skip
  const ccInput = h('input', { 'aria-label': 'Captions', 'data-transcripts-captions-toggle': '' }) as HTMLInputElement
  const cc = h('label', { class: 'tx-skip', title: 'Captions over the picture; drag them to move them' }, toggle(ccInput), h('span', {}, 'Captions'))
  ccInput.checked = state.prefs.captions

  // Row 3 (library recordings): edit, visibility, transcribe again.
  const edit = button('Edit', 'editor', { class: 'rv-ghost tx-small', 'data-transcripts-edit': '', 'aria-pressed': 'false' })
  const fix = h('input', { type: 'text', class: 'tx-fix', placeholder: 'Pick a word to correct', 'aria-label': 'Corrected word', 'data-transcripts-fix': '', disabled: true }) as HTMLInputElement
  const correct = button('Correct', 'check', { class: 'tx-small', 'data-transcripts-correct': '', disabled: true })
  const all = button('All', undefined, { class: 'tx-small', title: 'Correct every same word', 'data-transcripts-correct-all': '', disabled: true })
  const remove = h('button', { type: 'button', class: 'rv-iconbtn', title: 'Delete the word', 'aria-label': 'Delete the word', 'data-transcripts-delete-word': '', disabled: true }, icon('trash', 14)) as HTMLButtonElement
  const visibleInput = h('input', { 'aria-label': 'Show the transcript to viewers', 'data-transcripts-visible': '' }) as HTMLInputElement
  const visible = h('label', { class: 'tx-skip', title: 'Share pages show the transcript only when this is on' }, toggle(visibleInput), h('span', {}, 'Show to viewers'))
  visibleInput.checked = true
  const again = button('Transcribe again', 'refresh', { class: 'rv-ghost tx-small', 'data-transcripts-again': '' })

  const status = h('p', { class: 'tx-status', 'data-transcripts-status': '', role: 'status' }, 'Loading the transcript')
  const list = h('ol', { class: 'tx-list', 'data-transcripts-list': '' })

  // The empty state: transcribe here, import a file, or paste.
  const transcribe = button('Transcribe', 'wave', { class: 'rv-cta', 'data-transcripts-transcribe': '' })
  const fileInput = h('input', { type: 'file', accept: '.vtt,.srt,.txt,text/vtt,text/plain', class: 'tx-file', 'data-transcripts-import': '', 'aria-label': 'Import a transcript file' }) as HTMLInputElement
  const importBtn = h('label', { class: 'rv-btn tx-import' }, icon('download', 14), h('span', {}, 'Import VTT, SRT or TXT'), fileInput)
  const paste = h('textarea', { rows: '4', placeholder: 'Or paste a transcript: plain lines, [m:ss] stamps, SRT or VTT', 'aria-label': 'Paste a transcript', 'data-transcripts-paste': '' }) as HTMLTextAreaElement
  const pasteBtn = button('Use pasted text', 'check', { 'data-transcripts-paste-save': '' })
  const empty = h('div', { class: 'tx-empty', 'data-transcripts-empty': '', hidden: true }, transcribe, importBtn, paste, pasteBtn)

  const body = h('div', { class: 'tx-body', 'data-transcripts-body': '' }, list, live ? empty : null)
  const root = h('div', { class: 'tx', 'data-transcripts-panel': '' },
    h('div', { class: 'tx-row' }, search, count, copy, downloads),
    h('div', { class: 'tx-row' }, cc, skip),
    h('div', { class: 'tx-row' }, style, lang),
    live ? h('div', { class: 'tx-row', 'data-transcripts-editbar': '' }, edit, fix, correct, all, remove) : null,
    live ? h('div', { class: 'tx-row' }, visible, again) : null,
    status, body)

  let words: Word[] = []
  let wordEls: HTMLElement[] = []
  let segEls: HTMLElement[] = []
  let now = -1
  let picked = -1
  let editing = false
  let hits = new Set<number>()

  const say = (text: string): void => { if (status.textContent !== text) status.textContent = text }
  progressListeners.set(state, (job) => {
    if (!job) return
    say(job.state === 'error' ? job.message : job.state === 'done' ? 'Done' : `${job.message} ${Math.round(job.progress * 100)}%`)
  })

  const fill = (): void => {
    const t = state.t
    words = t?.words ?? []
    const segments = t?.segments ?? []
    const groups = wordsBySegment(words, segments)
    wordEls = words.map((w, i) => h('span', { class: `tx-w${w.filler ? ' is-filler' : ''}`, 'data-w': String(i), title: stamp(w.startMs) }, w.text))
    segEls = segments.map((s, k) => h('li', { class: 'tx-seg', 'data-seg': String(k) },
      h('button', { type: 'button', class: 'rv-time tx-time', 'data-seek': String(s.startMs), 'aria-label': `Play from ${stamp(s.startMs)}` }, stamp(s.startMs)),
      h('p', { class: 'tx-text' }, s.speaker ? h('strong', { class: 'tx-who' }, `${s.speaker} `) : null,
        ...(groups[k] ?? []).flatMap((i, n) => (n === 0 ? [wordEls[i]!] : [' ', wordEls[i]!])))))
    list.replaceChildren(...segEls)
    now = -1
    picked = -1
    empty.hidden = Boolean(t)
    list.hidden = !t
    if (t) say(`${words.length} words, ${t.engine}${t.edited ? ', corrected' : ''}`)
    else if (ctx.demo) say('This demo has no captions.')
    else say(state.status?.engine.available ? 'No transcript yet.' : 'No transcript yet. whisper.cpp is not installed: import or paste one, or see Settings, Transcripts.')
    transcribe.disabled = state.status ? !state.status.engine.available : false
    // Languages: the original, translations made, and (when a provider is set up) any language whisper knows.
    const have = Object.keys(t?.translations ?? {})
    const known = state.status?.languages ?? []
    const offer: [string, string][] = [['', t ? `Original (${t.language})` : 'Original language'],
      ...have.map((l): [string, string] => [l, `${known.find(([c]) => c === l)?.[1] ?? l} (translated)`]),
      ...(state.status?.translator.configured ? known.filter(([c]) => c !== t?.language && !have.includes(c)).map(([c, n]): [string, string] => [c, `Translate to ${n}`]) : [])]
    if (lang.options.length !== offer.length || offer.some(([v, label], i) => lang.options[i]?.value !== v || lang.options[i]?.textContent !== label)) {
      lang.replaceChildren(...offer.map(([v, label]) => h('option', { value: v }, label)))
    }
    lang.value = have.includes(state.prefs.language) ? state.prefs.language : ''
    visibleInput.checked = !state.hidden
    syncTranslatedLink()
    applySearch()
    track(ctx.now())
  }

  const syncTranslatedLink = (): void => {
    const l = state.translated() ? state.prefs.language : ''
    tDl.hidden = !l
    if (l) {
      tDl.setAttribute('href', ctx.src(`transcript-${l}.srt`))
      tDl.setAttribute('download', `${id}-${l}.srt`)
    }
  }

  const applySearch = (): void => {
    for (const i of hits) wordEls[i]?.classList.remove('is-hit')
    hits = new Set(findWords(words, search.value))
    for (const i of hits) wordEls[i]?.classList.add('is-hit')
    count.textContent = String(hits.size ? new Set([...hits].map((i) => segEls.findIndex((s) => s.contains(wordEls[i]!)))).size : 0)
    const first = [...hits][0]
    if (first !== undefined) wordEls[first]?.scrollIntoView({ block: 'nearest' })
  }

  // Follow playback: light the word being said and keep it in view (the list scrolls; nothing moves).
  const track = (ms: number): void => {
    const i = activeAt(words, ms, 300)
    if (i === now) return
    wordEls[now]?.classList.remove('is-now')
    now = i
    const el = wordEls[i]
    if (!el) return
    el.classList.add('is-now')
    if (!editing && document.activeElement !== search && body.offsetParent !== null) {
      const top = el.offsetTop - body.offsetTop
      if (top < body.scrollTop || top > body.scrollTop + body.clientHeight - 24) body.scrollTop = Math.max(0, top - body.clientHeight / 3)
    }
  }

  const pick = (i: number): void => {
    wordEls[picked]?.classList.remove('is-picked')
    picked = i
    wordEls[i]?.classList.add('is-picked')
    fix.value = words[i]?.text ?? ''
    for (const el of [fix, correct, all, remove]) (el as HTMLInputElement).disabled = i < 0
    fix.focus()
  }

  const save = async (next: Word[]): Promise<void> => {
    say('Saving')
    try {
      const t = await call<Transcript>(base(id), 'PUT', { words: next })
      state.set(t)
    } catch (error) {
      say((error as Error).message)
    }
  }

  list.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const seek = target.closest<HTMLElement>('[data-seek]')?.dataset['seek']
    if (seek !== undefined) { ctx.seek(Number(seek)); return }
    const w = target.closest<HTMLElement>('[data-w]')?.dataset['w']
    if (w === undefined) return
    if (editing) pick(Number(w))
    else ctx.seek(words[Number(w)]?.startMs ?? 0)
  })
  search.addEventListener('input', applySearch)
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const first = [...hits].find((i) => (words[i]?.startMs ?? 0) > ctx.now() + 50) ?? [...hits][0]
    if (first !== undefined) ctx.seek(words[first]!.startMs)
  })
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(plainText(state.segments())).then(() => {
      copy.dataset['copied'] = 'true'
      setTimeout(() => { delete copy.dataset['copied'] }, 1400)
    }, () => say('The clipboard is not available here.'))
  })
  downloads.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('a')) downloads.removeAttribute('open') })
  style.addEventListener('change', () => state.setPrefs({ style: style.value as CaptionStyle }))
  skipInput.addEventListener('change', () => state.setPrefs({ skip: skipInput.checked }))
  ccInput.addEventListener('change', () => state.setPrefs({ captions: ccInput.checked }))
  lang.addEventListener('change', async () => {
    const want = lang.value
    const t = state.t
    if (!want || !t || t.translations?.[want]) { state.setPrefs({ language: want }); syncTranslatedLink(); return }
    say('Translating')
    try {
      const next = await call<Transcript>(`${base(id)}/translate`, 'POST', { to: want })
      state.prefs = { ...state.prefs, language: want }
      savePrefs(state.prefs)
      state.set(next)
      state.setPrefs({})
    } catch (error) {
      lang.value = ''
      say((error as Error).message)
    }
  })
  edit.addEventListener('click', () => {
    editing = !editing
    edit.setAttribute('aria-pressed', String(editing))
    relabel(edit as HTMLButtonElement, editing ? 'Done' : 'Edit')
    root.classList.toggle('is-editing', editing)
    if (!editing) pick(-1)
  })
  const apply = (allSame: boolean): void => {
    if (picked < 0) return
    void save(correctWords(words, picked, fix.value, allSame))
  }
  correct.addEventListener('click', () => apply(false))
  all.addEventListener('click', () => apply(true))
  remove.addEventListener('click', () => { if (picked >= 0) void save(correctWords(words, picked, '')) })
  fix.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(false) })
  visibleInput.addEventListener('change', () => {
    void call(`${base(id)}/visibility`, 'PUT', { hidden: !visibleInput.checked }).then(() => { state.hidden = !visibleInput.checked }, (error: Error) => say(error.message))
  })
  const start = async (replace: boolean): Promise<void> => {
    if (replace && state.t?.edited && !confirm('This transcript was corrected by hand. Transcribe again and replace it?')) return
    say('Waiting to transcribe')
    try {
      await call(`${base(id)}/transcribe`, 'POST', replace ? { replace: true } : {})
      void follow(state)
    } catch (error) {
      say((error as Error).message)
    }
  }
  transcribe.addEventListener('click', () => void start(false))
  again.addEventListener('click', () => void start(true))
  const importText = async (text: string, format?: string): Promise<void> => {
    say('Reading the transcript')
    try {
      state.set(await call<Transcript>(`${base(id)}/import`, 'POST', { text, ...(format ? { format } : {}) }))
    } catch (error) {
      say((error as Error).message)
    }
  }
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0]
    if (!f) return
    if (f.size > 8 * 1024 * 1024) { say('That file is larger than 8 MB.'); return }
    const ext = /\.(vtt|srt|txt)$/i.exec(f.name)?.[1]?.toLowerCase()
    await importText(await f.text(), ext)
    fileInput.value = ''
  })
  pasteBtn.addEventListener('click', () => { if (paste.value.trim()) void importText(paste.value) })

  state.onData(fill)
  state.onPrefs(() => { style.value = state.prefs.style; skipInput.checked = state.prefs.skip; ccInput.checked = state.prefs.captions; syncTranslatedLink() })
  ctx.onTime(track)
  return root
}

/* Settings, Transcripts: engine status, model, language, auto-transcribe. Rows of fixed height, values set in place. */
function settingsPage(): HTMLElement {
  const v = (key: string, text: string): HTMLElement => h('span', { class: 'settings-value', 'data-transcripts-setting': key, 'data-titled': '' }, text)
  const row = (title: string, hint: string, control: HTMLElement): HTMLElement =>
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, title), h('span', {}, hint)), control)
  const model = select({ 'data-transcripts-model': '', 'aria-label': 'Model' }, [['tiny', 'Tiny, 78 MB, fastest'], ['base', 'Base, 148 MB, more accurate']], 'base')
  const download = h('button', { class: 'btn', type: 'button', 'data-transcripts-model-download': '' }, 'Download model') as HTMLButtonElement
  const language = select({ 'data-transcripts-default-language': '', 'aria-label': 'Language' }, [['auto', 'Detect from the first 30 seconds']], 'auto')
  const auto = select({ 'data-transcripts-auto': '', 'aria-label': 'Transcribe automatically' }, [['off', 'Off'], ['on', 'After each recording is saved']], 'off')
  const page = h('div', { 'data-transcripts-settings': '' },
    h('div', { class: 'settings-group' },
      row('Engine', 'whisper.cpp on this computer: FORMREC_WHISPER, or whisper-cli on PATH (for example brew install whisper-cpp). Nothing leaves this computer.', v('engine', 'Checking')),
      row('FFmpeg', 'Reads the recording\'s sound for whisper.cpp.', v('ffmpeg', 'Checking')),
      row('Model', 'Multilingual, more than 50 languages. Downloaded only when you ask, into the data folder, and checked against a pinned SHA-256.', model),
      row('Model file', 'The chosen model on this computer.', h('div', { class: 'tx-set-pair' }, v('model-state', 'Checking'), download)),
      row('Language', 'Detected, or the one most recordings are in. Each recording can be transcribed again in another.', language),
      row('Transcribe automatically', 'Starts a background transcription when a recording is saved. Walkthroughs always get theirs from their captions.', auto),
    ),
    h('p', { class: 'settings-note' }, 'Without whisper.cpp, import a VTT, SRT or TXT file, or paste a transcript, in the player\'s Transcript tab. Caption translation uses the AI provider in Settings, AI, when one is set up.'))
  const set = (key: string, text: string): void => {
    const el = page.querySelector<HTMLElement>(`[data-transcripts-setting="${key}"]`)
    if (el && el.textContent !== text) { el.textContent = text; el.title = text }
  }
  let st: Status | null = null
  let polling = false
  const refresh = async (): Promise<void> => {
    try {
      st = await call<Status>('/api/transcripts/status')
    } catch {
      set('engine', 'Not available')
      return
    }
    set('engine', st.engine.available ? `Found: ${st.engine.path ?? st.engine.name}` : 'Not installed')
    set('ffmpeg', st.ffmpeg.available ? 'Found' : 'Not installed')
    if (language.options.length === 1) language.append(...st.languages.map(([c, n]) => h('option', { value: c }, n)))
    model.value = st.settings.model
    language.value = st.settings.language
    auto.value = st.settings.auto ? 'on' : 'off'
    const m = st.models.find((x) => x.name === model.value)
    const busy = m?.job && (m.job.state === 'queued' || m.job.state === 'running')
    set('model-state', busy ? `Downloading ${Math.round((m!.job!.progress) * 100)}%` : m?.present ? 'Downloaded' : m?.job?.state === 'error' ? m.job.message : 'Not downloaded')
    download.disabled = Boolean(busy || m?.present)
    if (busy && !polling) {
      polling = true
      setTimeout(() => { polling = false; void refresh() }, 800)
    }
  }
  const put = (patch: Record<string, unknown>): void => { void call('/api/transcripts/settings', 'PUT', patch).then(refresh, () => undefined) }
  model.addEventListener('change', () => put({ model: model.value }))
  language.addEventListener('change', () => put({ language: language.value }))
  auto.addEventListener('change', () => put({ auto: auto.value === 'on' }))
  download.addEventListener('click', () => {
    const size = model.value === 'tiny' ? '78 MB' : '148 MB'
    if (!confirm(`Download the ${model.value} model (${size}) from huggingface.co/ggerganov/whisper.cpp into the data folder?`)) return
    download.disabled = true
    void call(`/api/transcripts/models/${model.value}`, 'POST').then(refresh, (e: Error) => set('model-state', e.message))
  })
  // Filled before anyone opens Settings, and again each time the Transcripts tab is chosen.
  void refresh()
  document.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-settings-tab="transcripts"], [data-settings-open="transcripts"]')) void refresh()
  })
  return page
}

function settingsIcon(): Element {
  return icon('wave', 18)
}

playerPanels.add({ id: 'transcripts', title: 'Transcript', order: 20, demo: true, render: transcriptPanel })
playerLayers.add({ id: 'transcripts-captions', order: 20, demo: true, place: 'stage', render: captionsLayer })
playerActions.add({ id: 'transcripts-cc', order: 20, demo: true, render: ccAction })
settingsSections.add({ id: 'transcripts', title: 'Transcripts', order: 30, icon: settingsIcon, render: settingsPage })
