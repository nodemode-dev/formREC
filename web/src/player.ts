import { api, type Anchor, type Chapter, type Recording, type Track } from './api.js'
import { DEMOS, demoFile } from './demos.js'
import { scanDuration, Timeline, type Lane } from './sync.js'
import { clock, h, safeHref } from './dom.js'

/** Where a recording's files come from: the library (with the token) or a demo shipped with the app. */
type Src = (file: string) => string

export async function playerView(id: string): Promise<HTMLElement> {
  const rec = await api.get(id)
  const remove = h('button', {
    onclick: async () => {
      if (!confirm(`Delete "${rec.title}"? This cannot be undone.`)) return
      await api.remove(id)
      location.hash = '#/library'
    },
  }, 'Delete')
  return view(rec, (file) => api.media(id, file), false, h('div', { class: 'row' }, h('h1', {}, rec.title), remove))
}

/** A demo: a finished recording shipped with FormRec, read from /demos/<id>/, never added to the library. */
export async function demoView(id: string): Promise<HTMLElement> {
  const response = await fetch(demoFile(id, 'recording.json'))
  if (!response.ok) throw new Error(`The demo could not be opened (${response.status}).`)
  const rec = (await response.json()) as Recording
  const name = DEMOS.find((d) => d.id === id)?.title ?? rec.title
  const bar = h('div', { class: 'demo-bar', 'data-demo-bar': id },
    h('span', { class: 'demo-flag' }, 'Demo'),
    h('span', {}, `${name}. A recording that ships with FormRec; your library is not changed.`),
    h('a', { href: '#/' }, 'Back to Home'),
  )
  return view(rec, (file) => demoFile(id, file), true, h('div', {}, bar, h('h1', {}, rec.title)))
}

function view(rec: Recording, src: Src, demo: boolean, head: HTMLElement): HTMLElement {
  const { stage, timeline, extra } = rec.tracks && rec.tracks.length > 0 ? tracksStage(rec, src, demo) : walkthroughStage(rec, src)
  const items = rec.chapters.map((c) => chapterItem(rec, c, (ms) => timeline.seek(ms)))
  timeline.onTime((ms) => rec.chapters.forEach((c, i) => items[i]?.classList.toggle('now', ms >= c.startMs && ms < c.endMs)))
  return h('section', {},
    head,
    rec.summary ? h('p', { class: 'muted' }, rec.summary) : null,
    codebaseLine(rec, demo),
    h('div', { class: 'player' }, h('div', {}, stage, extra), h('ol', { class: 'chapters' }, ...items)),
  )
}

function captions(video: HTMLVideoElement, src: Src): void {
  video.append(h('track', { kind: 'captions', label: 'Captions', srclang: 'en', src: src('captions.vtt'), default: true }))
  video.append(h('track', { kind: 'chapters', label: 'Chapters', srclang: 'en', src: src('chapters.vtt') }))
}

function walkthroughStage(rec: Recording, src: Src) {
  const video = h('video', { controls: true, preload: 'metadata', src: src(rec.video ?? 'video.webm') }) as HTMLVideoElement
  captions(video, src)
  scanDuration(video)
  return { stage: video, timeline: new Timeline([{ el: video, offsetMs: 0 }]), extra: null }
}

/** The main picture with the host's camera as a bubble, other cameras as tiles, every microphone heard. */
function tracksStage(rec: Recording, src: Src, demo: boolean) {
  const tracks = rec.tracks ?? []
  const media = (t: Track, attrs: Record<string, string | boolean>): HTMLMediaElement => {
    const el = h(t.kind === 'mic' ? 'audio' : 'video', { preload: 'auto', src: src(t.file), ...attrs }) as HTMLMediaElement
    scanDuration(el)
    return el
  }
  const main = tracks.find((t) => t.file === rec.video)
  const bubble = main?.kind === 'screen' ? tracks.find((t) => t.host && t.kind === 'camera') : undefined
  const lanes: Lane[] = []
  const tiles: HTMLElement[] = []
  let stage: HTMLElement
  if (main) {
    const lead = media(main, { controls: true, class: 'main', playsinline: true }) as HTMLVideoElement
    captions(lead, src)
    lanes.push({ el: lead, offsetMs: main.offsetMs })
    const parts: HTMLElement[] = [lead]
    if (bubble) {
      const el = media(bubble, { class: 'bubble', muted: true, playsinline: true })
      lanes.push({ el, offsetMs: bubble.offsetMs })
      parts.push(el)
    }
    stage = h('div', { class: 'composed' }, ...parts)
  } else {
    stage = h('div', { class: 'audio-only panel' }, h('strong', {}, 'Audio'))
  }
  for (const t of tracks.filter((x) => x !== main && x !== bubble)) {
    const el = media(t, t.kind === 'mic' ? {} : { class: 'tile', muted: true, playsinline: true })
    if (lanes.length === 0) el.controls = true
    lanes.push({ el, offsetMs: t.offsetMs })
    if (t.kind !== 'mic') tiles.push(el)
    else if (el.controls) stage.append(el)
    else el.hidden = true
  }
  const handoff = h('button', {}, 'Open in FormCut') as HTMLButtonElement
  const note = h('span', { class: 'muted' })
  handoff.addEventListener('click', async () => {
    handoff.disabled = true
    try {
      const done = await api.formcut(rec.id)
      note.textContent = `In FormCut: project ${done.projectId}, ${done.clips} tracks.`
    } catch (error) {
      note.textContent = (error as Error).message
    }
    handoff.disabled = false
  })
  const list = h('ul', { class: 'tracks' }, ...tracks.map((t) =>
    h('li', {}, h('a', { href: src(t.file), download: `${rec.id}-${t.id}.webm` }, `${t.person} ${t.kind}`),
      ` ${clock(t.durationMs)}${t.offsetMs > 50 ? `, starts at ${clock(t.offsetMs)}` : ''}${t.complete ? '' : ', incomplete'}`)))
  const extra = h('div', {},
    h('div', { class: 'tiles' }, ...tiles),
    demo ? null : h('div', { class: 'row gap-top' }, handoff, note),
    list,
  )
  return { stage, timeline: new Timeline(lanes), extra }
}

function codebaseLine(rec: Recording, demo: boolean): HTMLElement | null {
  const cb = rec.codebase
  if (!cb) return null
  if (demo) return h('p', { class: 'muted' }, "Code from FormRec's own repository, as it was when this demo was made")
  return h('p', { class: 'muted' }, `Code at ${cb.commit ? cb.commit.slice(0, 10) : 'an uncommitted tree'}${cb.root ? ` in ${cb.root}` : ''}`)
}

function chapterItem(rec: Recording, c: Chapter, seek: (ms: number) => void): HTMLElement {
  return h('li', { class: 'chapter', onclick: () => seek(c.startMs) },
    h('div', { class: 'row' }, h('span', { class: 'time' }, clock(c.startMs)), h('strong', {}, c.title)),
    c.say ? h('div', {}, c.say) : null,
    c.ui?.route || c.pageUrl ? h('div', { class: 'muted' }, `UI: ${c.ui?.label ?? c.ui?.route ?? c.pageUrl}`) : null,
    c.error ? h('div', { class: 'error' }, `This step failed: ${c.error}`) : null,
    ...c.code.map((a) => anchorBlock(rec, a)),
  )
}

function anchorBlock(rec: Recording, a: Anchor): HTMLElement {
  const where = `${a.path}${a.line ? `:${a.line}${a.endLine && a.endLine !== a.line ? `-${a.endLine}` : ''}` : ''}`
  const repo = safeHref(a.url)
  const root = rec.codebase?.root
  const editor = root && a.status === 'ok' ? `vscode://file/${encodeURI(`${root}/${a.path}`)}${a.line ? `:${a.line}` : ''}` : undefined
  return h('div', { class: 'anchor', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'row' },
      h('span', { class: 'path' }, where),
      h('span', { class: a.status === 'ok' ? 'status-ok' : 'status-bad' }, a.status === 'ok' ? '' : a.status),
    ),
    a.note ? h('div', { class: 'muted' }, a.note) : null,
    h('div', { class: 'row' },
      repo ? h('a', { href: repo, target: '_blank', rel: 'noopener noreferrer' }, 'Open on the forge') : null,
      editor ? h('a', { href: editor }, 'Open in editor') : null,
    ),
    a.snippet ? h('pre', {}, a.snippet) : null,
  )
}
