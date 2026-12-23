/**
 * The engage widgets, shared by the owner's player and the share agent's viewer page (which imports this module
 * dynamically, so it imports nothing at run time: its own h(), its own glyphs). Every widget builds its whole structure
 * when mounted, in reserved space, and later only updates text, attributes and keyed rows in place.
 *
 *   mountComments(el, ctx)   threads, mentions, timestamps, resolve, follow, recorded replies (camera or screen)
 *   mountReactions(el, ctx)  the reaction buttons with counts
 *   mountTimeline(el, ctx)   the strip under the picture: reactions, comments and tasks at their time
 *
 * ctx.api(path, init) answers the engage paths relative to one recording (docs/parity/engage.md): the owner's player
 * maps it to /api/engage/rec/<id>/<path>, the share page to /s-api/<shareId>/engage/<path>.
 */

export interface EngageWidgetContext {
  api(path: string, init?: RequestInit): Promise<Response>
  recordingId: string
  /** The playhead, in ms. */
  now(): number
  seek(ms: number): void
  /** The owner: resolves any thread, deletes any comment. */
  canModerate: boolean
  /** The app's window: called while a reply records; the answer is called once it is sent, cancelled or refused. */
  recording?(): () => void
}

export const REACTIONS = ['like', 'love', 'laugh', 'wow', 'clap', 'idea'] as const
export type ReactionKind = (typeof REACTIONS)[number]
export const REACTION_LABEL: Record<ReactionKind, string> = { like: 'Like', love: 'Love', laugh: 'Laugh', wow: 'Wow', clap: 'Clap', idea: 'Idea' }

export interface WComment {
  id: string; parentId?: string; authorId: string; authorName: string; text: string; atMs?: number; createdAt: string; editedAt?: string
  mentions: string[]; resolved: boolean; reply?: { file: string; kind: 'camera' | 'screen'; durationMs: number }
}
export interface WReaction { id: string; kind: ReactionKind; atMs: number; authorId: string; authorName: string; createdAt: string }
export interface WTask { id: string; text: string; atMs?: number; done: boolean }
export interface WCta { id: string; label: string; url: string; show: 'whole' | 'end' | 'window'; startMs?: number; endMs?: number; style: 'primary' | 'secondary' | 'outline'; source: 'manual' | 'suggested'; enabled: boolean }
export interface WState {
  recordingId: string; title: string; durationMs: number
  me: { id: string; name: string; owner: boolean; following: boolean }
  switches: { comments: boolean; reactions: boolean; replies: boolean; showViewCount: boolean; notifyComments: boolean }
  comments: WComment[]; reactions: WReaction[]; tasks: WTask[]; ctas: WCta[]; viewCount?: number
}

type Child = Node | string | null | undefined | false
type Attrs = Record<string, string | boolean | number | ((e: Event) => void) | undefined>

/** Build an element; text is never parsed as HTML. */
export function el(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (typeof v === 'function') node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c)
  return node
}

const SVG = 'http://www.w3.org/2000/svg'
type Shape = [string, Record<string, string>]
const GLYPHS: Record<string, Shape[]> = {
  like: [['path', { d: 'M7 11v9H4v-9zM7 11l3.6-6.4a1.9 1.9 0 0 1 3.4 1.6L13 10h5.2a2 2 0 0 1 2 2.4l-1.3 6A2 2 0 0 1 17 20H7' }]],
  love: [['path', { d: 'M12 20s-7.5-4.6-7.5-10.2A4.2 4.2 0 0 1 12 7.2a4.2 4.2 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z' }]],
  laugh: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M8 10.5l1.5-1 1.5 1M13 10.5l1.5-1 1.5 1' }], ['path', { d: 'M7.8 13.5h8.4a4.2 4.2 0 0 1-8.4 0z', fill: 'currentColor' }]],
  wow: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['circle', { cx: '9', cy: '10', r: '.9', fill: 'currentColor' }], ['circle', { cx: '15', cy: '10', r: '.9', fill: 'currentColor' }], ['circle', { cx: '12', cy: '15.2', r: '2' }]],
  clap: [['path', { d: 'M9.5 20.5l-4-4a2 2 0 0 1 0-2.8l6-6a1.4 1.4 0 0 1 2 2l-2.3 2.3 4.8-4.8a1.4 1.4 0 0 1 2 2L13.2 14l4-4a1.4 1.4 0 0 1 2 2l-6 6a5 5 0 0 1-3.7 2.5z' }], ['path', { d: 'M4 6.5l1.5 1M7 3.5l.5 2M3 10l2 .2' }]],
  idea: [['path', { d: 'M9.2 17.5h5.6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6v.6h5.6v-.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z' }]],
  comment: [['path', { d: 'M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-4 3.5V17H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z' }]],
  reply: [['path', { d: 'M10 8L5 12.5 10 17M5.5 12.5H14a5 5 0 0 1 5 5V19' }]],
  check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
  reopen: [['path', { d: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6' }]],
  trash: [['path', { d: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3' }]],
  edit: [['path', { d: 'M4 20h4L19 9l-4-4L4 16z' }]],
  camera: [['rect', { x: '3', y: '6', width: '13', height: '12', rx: '2' }], ['path', { d: 'M16 10l5-3v10l-5-3z' }]],
  screen: [['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }], ['path', { d: 'M8 20h8M12 16v4' }]],
  stop: [['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '1.5', fill: 'currentColor', stroke: 'none' }]],
  play: [['path', { d: 'M8 5.5v13l10-6.5z', fill: 'currentColor' }]],
  bell: [['path', { d: 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0' }]],
  task: [['rect', { x: '4', y: '4', width: '16', height: '16', rx: '3' }], ['path', { d: 'M8 12l3 3 5-6' }]],
  clock: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M12 7.5V12l3 2' }]],
}

/** An inline currentColor glyph. Reactions are drawn with these, never with emoji. */
export function glyph(name: string, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'eg-glyph' })) svg.setAttribute(k, v)
  for (const [tag, attrs] of GLYPHS[name] ?? []) {
    const shape = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v)
    svg.append(shape)
  }
  return svg
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString()
}

/** Text with its http(s) links as links; everything else stays text. */
function richText(text: string): Node[] {
  const out: Node[] = []
  let last = 0
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)))
    let href: string | undefined
    try { const u = new URL(m[0]); href = u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined } catch { href = undefined }
    out.push(href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, m[0]) : document.createTextNode(m[0]))
    last = m.index + m[0].length
  }
  out.push(document.createTextNode(text.slice(last)))
  return out
}

/** One state per recording context, shared by every widget mounted with the same ctx. */
export class EngageClient {
  state: WState | null = null
  private listeners = new Set<(s: WState) => void>()
  private timer: number | undefined
  constructor(readonly ctx: EngageWidgetContext) {}

  on(listener: (s: WState) => void): void {
    this.listeners.add(listener)
    if (this.state) listener(this.state)
  }

  set(state: WState): void {
    this.state = state
    for (const l of this.listeners) l(state)
  }

  async load(): Promise<WState | null> {
    try {
      const res = await this.ctx.api('state')
      if (res.ok) this.set((await res.json()) as WState)
    } catch { /* offline: keep what is shown */ }
    return this.state
  }

  /** Refresh every 10 s while the page is visible and the anchor is still in the document. */
  poll(anchor: Element): void {
    if (this.timer !== undefined) return
    this.timer = window.setInterval(() => {
      if (!anchor.isConnected) { window.clearInterval(this.timer); this.timer = undefined; return }
      if (document.visibilityState === 'visible') void this.load()
    }, 10_000)
  }

  async send(path: string, method: string, body?: unknown): Promise<unknown> {
    const res = await this.ctx.api(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const value = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) throw new Error(value.error ?? res.statusText)
    await this.load()
    return value
  }
}

const clients = new WeakMap<EngageWidgetContext, EngageClient>()
export function engageClient(ctx: EngageWidgetContext): EngageClient {
  let c = clients.get(ctx)
  if (!c) {
    c = new EngageClient(ctx)
    clients.set(ctx, c)
    void c.load()
  }
  return c
}

/** People for @mentions, fetched once per context. */
const peopleCache = new WeakMap<EngageWidgetContext, Promise<{ id: string; name: string }[]>>()
function people(ctx: EngageWidgetContext): Promise<{ id: string; name: string }[]> {
  let p = peopleCache.get(ctx)
  if (!p) {
    p = ctx.api('people').then((r) => (r.ok ? r.json() : []), () => [])
    peopleCache.set(ctx, p)
  }
  return p
}

// Comments ----------------------------------------------------------------------------------------------------------

export function mountComments(root: HTMLElement, ctx: EngageWidgetContext): EngageClient {
  const client = engageClient(ctx)
  root.setAttribute('data-engage', 'comments')
  root.classList.add('eg-root', 'eg-comments')
  let filter: 'open' | 'all' = 'open'
  const count = el('span', { class: 'eg-count', 'data-eg-count': '' }, '0')
  const follow = el('button', { type: 'button', class: 'eg-chip', 'data-eg-follow': '', 'aria-pressed': 'false' }, glyph('bell', 13), el('span', { 'data-eg-follow-label': '' }, 'Follow'))
  const segOpen = el('button', { type: 'button', class: 'eg-seg', 'data-eg-filter': 'open', 'aria-pressed': 'true' }, 'Open')
  const segAll = el('button', { type: 'button', class: 'eg-seg', 'data-eg-filter': 'all', 'aria-pressed': 'false' }, 'All')
  const head = el('div', { class: 'eg-head' }, glyph('comment', 14), el('span', { class: 'eg-head-title' }, 'Comments'), count,
    el('span', { class: 'eg-segs', role: 'group', 'aria-label': 'Show' }, segOpen, segAll), follow)
  const composer = composerBox(client, ctx, {})
  const list = el('div', { class: 'eg-list', 'data-eg-list': '', role: 'list' })
  const empty = el('p', { class: 'eg-empty', 'data-eg-empty': '' }, 'No comments yet. Comments sit at the moment they were left.')
  const off = el('p', { class: 'eg-empty eg-gate-off', 'data-eg-off': '', hidden: true }, 'Comments are turned off for this recording.')
  list.append(empty)
  // The comment box and the "turned off" note share one place: the box keeps its height (hidden, not removed) and the
  // note sits over it, so nothing below moves whichever the first state turns out to be.
  const gate = el('div', { class: 'eg-gate', 'data-eg-gate': 'pending' }, composer.box, off)
  root.append(head, gate, list)

  for (const seg of [segOpen, segAll]) seg.addEventListener('click', () => {
    filter = seg.dataset['egFilter'] as 'open' | 'all'
    segOpen.setAttribute('aria-pressed', String(filter === 'open'))
    segAll.setAttribute('aria-pressed', String(filter === 'all'))
    if (client.state) draw(client.state)
  })
  follow.addEventListener('click', () => {
    const on = follow.getAttribute('aria-pressed') !== 'true'
    void client.send('follow', on ? 'PUT' : 'DELETE').catch(() => undefined)
  })

  const rows = new Map<string, ThreadRow>()
  const draw = (s: WState) => {
    const roots = s.comments.filter((c) => !c.parentId).sort((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity) || a.createdAt.localeCompare(b.createdAt))
    const shown = roots.filter((c) => filter === 'all' || !c.resolved)
    setText(count, String(s.comments.length))
    follow.setAttribute('aria-pressed', String(s.me.following))
    setText(follow.querySelector('[data-eg-follow-label]')!, s.me.following ? 'Following' : 'Follow')
    const allowed = s.switches.comments || s.me.owner
    off.hidden = allowed
    gate.dataset['egGate'] = allowed ? 'open' : 'off'
    composer.setReplies(s.switches.replies || s.me.owner)
    empty.hidden = shown.length > 0
    setText(empty, roots.length > 0 ? 'Every thread is resolved. Show All to see them.' : 'No comments yet. Comments sit at the moment they were left.')
    const keep = new Set(shown.map((c) => c.id))
    for (const [id, row] of rows) if (!keep.has(id)) { row.node.remove(); rows.delete(id) }
    for (const c of shown) {
      let row = rows.get(c.id)
      if (!row) { row = threadRow(client, ctx, c); rows.set(c.id, row) }
      row.update(c, s.comments.filter((x) => x.parentId === c.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), s)
      list.append(row.node)
    }
  }
  client.on(draw)
  client.poll(root)
  return client
}

function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text
}

interface Composer { box: HTMLElement; setReplies(on: boolean): void }

/** The comment box: text, the moment it is about, @mention suggestions, and a recorded reply. */
function composerBox(client: EngageClient, ctx: EngageWidgetContext, opts: { parentId?: string; onDone?: () => void }): Composer {
  const thread = opts.parentId !== undefined
  const text = el('textarea', { class: 'eg-input', rows: thread ? 2 : 3, maxlength: 4000, placeholder: thread ? 'Answer this thread' : 'Add a comment. Type @ to mention someone', 'data-eg-text': '' }) as HTMLTextAreaElement
  const at = el('input', { type: 'checkbox', 'data-eg-at': '', checked: !thread }) as HTMLInputElement
  const atLabel = el('span', { class: 'eg-at-time', 'data-eg-at-time': '' }, clock(ctx.now()))
  const atBox = thread ? null : el('label', { class: 'eg-at' }, at, el('span', {}, 'at'), atLabel)
  const send = el('button', { type: 'submit', class: 'eg-btn eg-primary', 'data-eg-send': '' }, thread ? 'Answer' : 'Comment') as HTMLButtonElement
  const cam = el('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-record': 'camera', title: 'Record a camera reply', 'aria-label': 'Record a camera reply' }, glyph('camera', 14)) as HTMLButtonElement
  const scr = el('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-record': 'screen', title: 'Record a screen reply', 'aria-label': 'Record a screen reply' }, glyph('screen', 14)) as HTMLButtonElement
  const note = el('span', { class: 'eg-note', 'data-eg-note': '', role: 'status' })
  const suggest = el('div', { class: 'eg-suggest', role: 'listbox', 'data-eg-suggest': '', hidden: true })
  const recorder = el('div', { class: 'eg-recorder', 'data-eg-recorder': '', hidden: true })
  const picked = new Set<string>()
  const box = el('form', { class: `eg-composer${thread ? ' is-thread' : ''}`, 'data-eg-composer': thread ? 'thread' : 'root' },
    el('div', { class: 'eg-field' }, text, suggest),
    recorder,
    el('div', { class: 'eg-row' }, atBox, el('span', { class: 'eg-spacer' }), note, cam, scr, send),
  )
  // The time label follows the playhead without moving anything (fixed-width slot).
  if (atBox) window.setInterval(() => { if (box.isConnected && !text.value) setText(atLabel, clock(ctx.now())) }, 500)
  text.addEventListener('input', () => void mentionSuggest())
  async function mentionSuggest(): Promise<void> {
    const before = text.value.slice(0, text.selectionStart ?? text.value.length)
    const m = /@([^\s@]{0,30})$/.exec(before)
    if (!m) { suggest.hidden = true; return }
    const q = m[1]!.toLowerCase()
    const list = (await people(ctx)).filter((p) => p.name.toLowerCase().startsWith(q)).slice(0, 6)
    suggest.replaceChildren(...list.map((p) => el('button', { type: 'button', role: 'option', class: 'eg-option', 'data-eg-person': p.id, onclick: () => {
      const start = before.length - m[0].length
      text.value = `${text.value.slice(0, start)}@${p.name} ${text.value.slice(before.length)}`
      picked.add(p.id)
      suggest.hidden = true
      text.focus()
    } }, `@${p.name}`)))
    suggest.hidden = list.length === 0
  }
  box.addEventListener('submit', (e) => {
    e.preventDefault()
    const value = text.value.trim()
    if (!value) return
    send.disabled = true
    const body: Record<string, unknown> = { text: value, mentions: [...picked] }
    if (opts.parentId) body['parentId'] = opts.parentId
    else if (at.checked) body['atMs'] = Math.round(ctx.now())
    void client.send('comments', 'POST', body).then(() => {
      text.value = ''
      picked.clear()
      setText(note, '')
      opts.onDone?.()
    }, (error: Error) => setText(note, error.message)).finally(() => { send.disabled = false })
  })
  for (const b of [cam, scr]) b.addEventListener('click', () => void recordReply(client, ctx, b.dataset['egRecord'] as 'camera' | 'screen', recorder, note, () => ({ parentId: opts.parentId, atMs: !opts.parentId && at.checked ? Math.round(ctx.now()) : undefined, text: text.value.trim() }), () => { text.value = ''; opts.onDone?.() }))
  return { box, setReplies(on) { cam.hidden = !on; scr.hidden = !on } }
}

/** Record a short camera or screen reply in the browser and attach it (R3-50). At most five minutes. */
async function recordReply(client: EngageClient, ctx: EngageWidgetContext, kind: 'camera' | 'screen', box: HTMLElement, note: HTMLElement, meta: () => { parentId?: string; atMs?: number; text: string }, done: () => void): Promise<void> {
  if (!box.hidden) return
  let stream: MediaStream
  try {
    stream = kind === 'camera'
      ? await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 }, audio: true })
      : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
    if (kind === 'screen') {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null)
      for (const t of mic?.getAudioTracks() ?? []) stream.addTrack(t)
    }
  } catch (error) {
    setText(note, `Could not start: ${(error as Error).message}`)
    return
  }
  const preview = el('video', { class: 'eg-preview', muted: true, playsinline: true, autoplay: true }) as HTMLVideoElement
  preview.muted = true
  preview.srcObject = stream
  const time = el('span', { class: 'eg-rec-time', 'data-eg-rec-time': '' }, '0:00')
  const stop = el('button', { type: 'button', class: 'eg-btn eg-danger', 'data-eg-rec-stop': '' }, glyph('stop', 12), el('span', {}, 'Stop and send')) as HTMLButtonElement
  const cancel = el('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-rec-cancel': '' }, 'Cancel') as HTMLButtonElement
  box.replaceChildren(el('div', { class: 'eg-preview-box' }, preview), el('div', { class: 'eg-row' }, el('span', { class: 'eg-rec-dot' }), time, el('span', { class: 'eg-spacer' }), cancel, stop))
  box.hidden = false
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm'
  const rec = new MediaRecorder(stream, { mimeType: mime })
  const chunks: Blob[] = []
  const started = performance.now()
  let cancelled = false
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
  const tick = window.setInterval(() => {
    const ms = performance.now() - started
    setText(time, clock(ms))
    if (ms > 5 * 60_000) rec.stop()
  }, 250)
  const finish = new Promise<void>((resolve) => { rec.onstop = () => resolve() })
  stop.onclick = () => rec.stop()
  cancel.onclick = () => { cancelled = true; rec.stop() }
  for (const t of stream.getVideoTracks()) t.addEventListener('ended', () => { if (rec.state !== 'inactive') rec.stop() })
  rec.start(1000)
  const release = ctx.recording?.()
  await finish
  window.clearInterval(tick)
  const durationMs = Math.round(performance.now() - started)
  for (const t of stream.getTracks()) t.stop()
  box.hidden = true
  box.replaceChildren()
  if (cancelled || chunks.length === 0) { release?.(); return }
  setText(note, 'Sending the reply...')
  const m = meta()
  const q = new URLSearchParams({ kind, durationMs: String(durationMs) })
  if (m.parentId) q.set('parentId', m.parentId)
  if (m.atMs !== undefined) q.set('atMs', String(m.atMs))
  if (m.text) q.set('text', m.text)
  try {
    const res = await ctx.api(`replies?${q}`, { method: 'POST', headers: { 'Content-Type': 'video/webm' }, body: new Blob(chunks, { type: 'video/webm' }) })
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
    setText(note, '')
    done()
    await client.load()
  } catch (error) {
    setText(note, `The reply was not sent: ${(error as Error).message}`)
  } finally {
    release?.()
  }
}

interface ThreadRow { node: HTMLElement; update(root: WComment, answers: WComment[], s: WState): void }

function threadRow(client: EngageClient, ctx: EngageWidgetContext, first: WComment): ThreadRow {
  const head = commentItem(client, ctx, first, true)
  const answers = el('div', { class: 'eg-answers', 'data-eg-answers': '' })
  const replyBtn = el('button', { type: 'button', class: 'eg-link', 'data-eg-answer': '' }, glyph('reply', 12), el('span', {}, 'Answer')) as HTMLButtonElement
  const slot = el('div', { class: 'eg-answer-slot' })
  const node = el('div', { class: 'eg-thread', role: 'listitem', 'data-eg-thread': first.id }, head.node, answers, el('div', { class: 'eg-thread-foot' }, replyBtn), slot)
  replyBtn.addEventListener('click', () => {
    if (slot.firstChild) { slot.replaceChildren(); return }
    const c = composerBox(client, ctx, { parentId: first.id, onDone: () => slot.replaceChildren() })
    slot.append(c.box)
    c.box.querySelector('textarea')?.focus()
  })
  const items = new Map<string, ReturnType<typeof commentItem>>()
  return {
    node,
    update(root, list, s) {
      head.update(root, s)
      node.classList.toggle('is-resolved', root.resolved)
      const keep = new Set(list.map((c) => c.id))
      for (const [id, item] of items) if (!keep.has(id)) { item.node.remove(); items.delete(id) }
      for (const c of list) {
        let item = items.get(c.id)
        if (!item) { item = commentItem(client, ctx, c, false); items.set(c.id, item) }
        item.update(c, s)
        answers.append(item.node)
      }
      replyBtn.hidden = !(s.switches.comments || s.me.owner)
    },
  }
}

function commentItem(client: EngageClient, ctx: EngageWidgetContext, first: WComment, isRoot: boolean) {
  const author = el('strong', { class: 'eg-author' })
  const when = el('span', { class: 'eg-when' })
  const time = el('button', { type: 'button', class: 'eg-time', 'data-eg-seek': '' })
  const badge = el('span', { class: 'eg-badge', 'data-eg-resolved': '', hidden: true }, glyph('check', 11), 'Resolved')
  const body = el('div', { class: 'eg-text', 'data-eg-body': '' })
  const media = el('div', { class: 'eg-media', 'data-eg-media': '', hidden: true })
  const resolve = el('button', { type: 'button', class: 'eg-icon', 'data-eg-resolve': '' }) as HTMLButtonElement
  const edit = el('button', { type: 'button', class: 'eg-icon', 'data-eg-edit': '', title: 'Edit', 'aria-label': 'Edit' }, glyph('edit', 13)) as HTMLButtonElement
  const del = el('button', { type: 'button', class: 'eg-icon', 'data-eg-delete': '', title: 'Delete', 'aria-label': 'Delete' }, glyph('trash', 13)) as HTMLButtonElement
  const node = el('div', { class: `eg-comment${isRoot ? ' is-root' : ''}`, 'data-eg-comment': first.id },
    el('div', { class: 'eg-meta' }, el('span', { class: 'eg-avatar', 'aria-hidden': 'true' }), author, time, when, badge, el('span', { class: 'eg-spacer' }), isRoot ? resolve : null, edit, del),
    body, media)
  let current = first
  let text = ''
  time.addEventListener('click', () => { if (current.atMs !== undefined) ctx.seek(current.atMs) })
  resolve.addEventListener('click', () => void client.send(`comments/${current.id}`, 'PATCH', { resolved: !current.resolved }).catch(() => undefined))
  del.addEventListener('click', () => { if (confirm('Delete this comment?')) void client.send(`comments/${current.id}`, 'DELETE').catch(() => undefined) })
  edit.addEventListener('click', () => {
    const next = prompt('Edit the comment', current.text)
    if (next !== null && next.trim()) void client.send(`comments/${current.id}`, 'PATCH', { text: next.trim() }).catch(() => undefined)
  })
  return {
    node,
    update(c: WComment, s: WState) {
      current = c
      setText(author, c.authorName)
      setText(when, ago(c.createdAt) + (c.editedAt ? ' (edited)' : ''))
      time.hidden = c.atMs === undefined
      setText(time, c.atMs === undefined ? '' : clock(c.atMs))
      badge.hidden = !(isRoot && c.resolved)
      const avatar = node.querySelector('.eg-avatar')!
      setText(avatar, c.authorName.trim().charAt(0).toUpperCase() || '?')
      if (text !== c.text) { text = c.text; body.replaceChildren(...richText(c.text)) }
      const mine = c.authorId === s.me.id
      edit.hidden = !mine || !!c.reply
      del.hidden = !(mine || ctx.canModerate)
      if (isRoot) {
        resolve.hidden = !(ctx.canModerate || mine)
        resolve.replaceChildren(glyph(c.resolved ? 'reopen' : 'check', 13))
        resolve.title = c.resolved ? 'Reopen' : 'Resolve'
        resolve.setAttribute('aria-label', resolve.title)
      }
      if (c.reply && media.hidden) {
        media.hidden = false
        const play = el('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-play-reply': c.id }, glyph('play', 12), el('span', {}, `Play the ${c.reply.kind} reply (${clock(c.reply.durationMs)})`)) as HTMLButtonElement
        media.append(play)
        play.addEventListener('click', () => void (async () => {
          play.disabled = true
          const res = await ctx.api(`replies/${c.id}`)
          if (!res.ok) { play.disabled = false; return }
          const url = URL.createObjectURL(await res.blob())
          const video = el('video', { class: 'eg-preview', controls: true, autoplay: true, playsinline: true, src: url }) as HTMLVideoElement
          media.replaceChildren(el('div', { class: 'eg-preview-box' }, video))
        })())
      }
    },
  }
}

// Reactions ---------------------------------------------------------------------------------------------------------

export function mountReactions(root: HTMLElement, ctx: EngageWidgetContext): EngageClient {
  const client = engageClient(ctx)
  root.setAttribute('data-engage', 'reactions')
  root.classList.add('eg-root', 'eg-reactions')
  const counts = new Map<ReactionKind, HTMLElement>()
  const buttons = REACTIONS.map((kind) => {
    const n = el('span', { class: 'eg-react-n', 'data-eg-react-count': kind }, '0')
    counts.set(kind, n)
    const b = el('button', { type: 'button', class: 'eg-react', 'data-eg-react': kind, title: `${REACTION_LABEL[kind]} at this moment`, 'aria-label': `${REACTION_LABEL[kind]} at this moment` }, glyph(kind, 18), n) as HTMLButtonElement
    b.addEventListener('click', () => {
      b.disabled = true
      void client.send('reactions', 'POST', { kind, atMs: Math.round(ctx.now()) }).catch(() => undefined).finally(() => { b.disabled = false })
    })
    return b
  })
  root.append(...buttons)
  client.on((s) => {
    for (const kind of REACTIONS) setText(counts.get(kind)!, String(s.reactions.filter((r) => r.kind === kind).length))
    const on = s.switches.reactions || s.me.owner
    for (const b of buttons) b.disabled = !on
    root.toggleAttribute('data-eg-off', !on)
  })
  client.poll(root)
  return client
}

// Timeline strip ----------------------------------------------------------------------------------------------------

/** Markers for reactions (the 50 most recent), comments and tasks at their time, on a strip aligned to the timeline. */
export function mountTimeline(root: HTMLElement, ctx: EngageWidgetContext, durationMs: number): EngageClient {
  const client = engageClient(ctx)
  root.setAttribute('data-engage', 'timeline')
  root.classList.add('eg-root', 'eg-timeline')
  const track = el('div', { class: 'eg-track', 'data-eg-track': '' })
  const head = el('div', { class: 'eg-playhead', 'data-eg-playhead': '' })
  track.append(head)
  root.append(track)
  const markers = new Map<string, HTMLElement>()
  let duration = durationMs
  const place = (ms: number) => `${Math.min(100, Math.max(0, (ms / Math.max(1, duration)) * 100)).toFixed(3)}%`
  // The playhead moves by transform only: moving it with left would count as layout shift four times a second.
  window.setInterval(() => {
    if (!root.isConnected) return
    const x = (Math.min(1, Math.max(0, ctx.now() / Math.max(1, duration))) * track.clientWidth).toFixed(1)
    head.style.transform = `translateX(${x}px)`
  }, 250)
  track.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-eg-marker]')
    if (target) { ctx.seek(Number(target.dataset['egAt'])); return }
    const box = track.getBoundingClientRect()
    ctx.seek(Math.round(((e.clientX - box.left) / box.width) * duration))
  })
  client.on((s) => {
    if (s.durationMs > 0) duration = s.durationMs
    const want: { key: string; kind: string; atMs: number; label: string }[] = []
    for (const r of [...s.reactions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50)) want.push({ key: r.id, kind: r.kind, atMs: r.atMs, label: `${r.authorName}: ${REACTION_LABEL[r.kind]} at ${clock(r.atMs)}` })
    for (const c of s.comments) if (!c.parentId && c.atMs !== undefined) want.push({ key: c.id, kind: c.reply ? 'reply' : 'comment', atMs: c.atMs, label: `${c.authorName} at ${clock(c.atMs)}: ${c.text.slice(0, 80)}` })
    for (const t of s.tasks) if (t.atMs !== undefined) want.push({ key: t.id, kind: 'task', atMs: t.atMs, label: `Task at ${clock(t.atMs)}: ${t.text.slice(0, 80)}` })
    const keep = new Set(want.map((w) => w.key))
    for (const [k, m] of markers) if (!keep.has(k)) { m.remove(); markers.delete(k) }
    for (const w of want) {
      let m = markers.get(w.key)
      if (!m) {
        const lane = REACTIONS.includes(w.kind as ReactionKind) ? 'react' : w.kind
        m = el('button', { type: 'button', class: `eg-marker is-${lane}`, 'data-eg-marker': w.kind, 'data-eg-id': w.key }, glyph(w.kind === 'reply' ? 'camera' : w.kind, 12))
        markers.set(w.key, m)
        track.append(m)
      }
      m.dataset['egAt'] = String(w.atMs)
      m.style.left = place(w.atMs)
      m.title = w.label
      m.setAttribute('aria-label', w.label)
    }
  })
  client.poll(root)
  return client
}
