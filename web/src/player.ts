import { api, type Anchor, type Chapter, type Recording, type Track } from './api.js'
import { DEMOS, demoFile } from './demos.js'
import { playerLinkApi } from './player-link.js'
import { scanDuration, Timeline, type Lane } from './sync.js'
import { clock, h, safeHref } from './dom.js'
import { button, icon, length, panel, when } from './view-kit.js'
import { playerActions, playerControls, playerLayers, playerPanels, recordingActions, type PlayerContext, type RecordingAction } from './features/registry.js'
import { controlBar, startPlay } from './player-controls.js'

/** Where a recording's files come from: the library (with the token) or a demo shipped with the app. */
type Src = (file: string) => string

export async function playerView(id: string): Promise<HTMLElement> {
  const rec = await api.get(id)
  const remove = button('Delete', 'trash', {
    class: 'rv-danger',
    'data-player-delete': '',
    onclick: async () => {
      if (!confirm(`Delete "${rec.title}"? This cannot be undone.`)) return
      await api.remove(id)
      location.hash = '#/library'
    },
  })
  const actions = h('div', { class: 'rv-actions', 'data-player-actions': '' }, remove)
  return view(rec, (file) => api.media(id, file), false, heading(rec, actions), actions)
}

/** The title, what the recording is (date, length, chapters, who made it), and the actions. */
function heading(rec: Recording, actions: HTMLElement | null): HTMLElement {
  const agent = rec.source === 'agent'
  return h('header', { class: 'rv-viewhead rv-player-head' },
    h('div', { class: 'rv-player-title' },
      h('h1', {}, rec.title),
      h('div', { class: 'rv-card-foot' },
        h('span', { class: 'rv-meta-item' }, icon('clock', 12), when(rec.createdAt)),
        h('span', { class: 'rv-meta-item' }, icon('film', 12), length(rec.durationMs)),
        h('span', { class: 'rv-meta-item' }, icon('chapters', 12), `${rec.chapters.length} ${rec.chapters.length === 1 ? 'chapter' : 'chapters'}`),
        h('span', { class: `tag rv-tag${agent ? ' is-agent' : ''}`, 'data-source': rec.source }, icon(agent ? 'agent' : 'record', 11), agent ? 'made by an agent' : 'recorded'),
      ),
    ),
    actions,
  )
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
  return view(rec, (file) => demoFile(id, file), true, h('div', {}, bar, heading(rec, null)), null)
}

/**
 * A player link: one recording opened with its player key (player-link.ts), read only like a demo, with no library
 * actions, since the key reaches nothing else.
 */
export async function linkView(id: string, key: string): Promise<HTMLElement> {
  const rec = await playerLinkApi.get(id, key)
  const bar = h('div', { class: 'demo-bar', 'data-link-bar': id },
    h('span', { class: 'demo-flag' }, 'Player link'),
    h('span', {}, 'This link opens this recording only. Open FormRec itself for your library and the rest.'),
  )
  return view(rec, (file) => playerLinkApi.media(id, file, key), true, h('div', {}, bar, heading(rec, null)), null, 'link')
}

/** The view's kind: the library's player, a demo, or a player link (both of the last two read only, like a demo). */
type Kind = 'player' | 'demo' | 'link'

function view(rec: Recording, src: Src, demo: boolean, head: HTMLElement, actions: HTMLElement | null, kind: Kind = demo ? 'demo' : 'player'): HTMLElement {
  const { stage, timeline, extra } = rec.tracks && rec.tracks.length > 0 ? tracksStage(rec, src, demo, actions) : walkthroughStage(rec, src)
  const items = rec.chapters.map((c) => chapterItem(rec, c, (ms) => timeline.seek(ms)))
  // Only the chapter whose state changed is touched, so the list does not repaint four times a second.
  timeline.onTime((ms) => rec.chapters.forEach((c, i) => {
    const now = ms >= c.startMs && ms < c.endMs
    const item = items[i]
    if (item && item.classList.contains('now') !== now) item.classList.toggle('now', now)
  }))
  const chapters = rec.chapters.length > 0
    ? h('ol', { class: 'chapters rv-chapters', 'data-player-chapters': '' }, ...items)
    : h('p', { class: 'rv-hint rv-pad' }, 'This recording has no chapters. Marks made while recording become chapters.')
  // What features add (web/src/features/registry.ts): drawn now, in this first frame, never inserted later.
  const leave = new AbortController()
  window.addEventListener('formrec:leave', () => leave.abort(), { once: true })
  const box = stage.querySelector<HTMLElement>('.rv-stage-screen') ?? stage
  const lead = timeline.elements[0]!
  const ctx: PlayerContext = {
    rec, demo, src,
    now: () => timeline.ms,
    seek: (ms) => timeline.seek(ms),
    play: () => { void startPlay(lead) },
    pause: () => { lead.pause() },
    onTime: (listener) => timeline.onTime(listener),
    video: box.querySelector<HTMLVideoElement>('video'),
    media: () => timeline.elements,
    stage: box,
    signal: leave.signal,
    reload: () => window.dispatchEvent(new HashChangeEvent('hashchange')),
  }
  const shown = <T extends { demo?: boolean }>(list: readonly T[]): T[] => list.filter((x) => !demo || x.demo === true)
  // The picture and its bar are one frame (what full screen shows), shaped like the recording when its size is known.
  const frame = h('div', { class: 'rv-player-frame', 'data-player-frame': '', 'data-pc-frame': '' })
  const shape = rec.viewport
  if (shape && shape.width > 0 && shape.height > 0 && shape.width / shape.height >= 0.4 && shape.width / shape.height <= 3) {
    frame.style.setProperty('--stage-ar', `${shape.width} / ${shape.height}`)
    frame.style.setProperty('--stage-ar-n', (shape.width / shape.height).toFixed(4))
  }
  const controls = controlBar({
    lead, timeline, durationMs: rec.durationMs, chapters: rec.chapters, frame, stage: box, video: ctx.video,
    extra: shown(playerControls.all()).map((c) => c.render(ctx)), signal: leave.signal,
  })
  // Over the picture, under every feature's layer: a click plays or pauses, a double click goes full screen.
  box.append(controls.surface, controls.bigPlay)
  frame.append(stage, controls.bar)
  for (const layer of shown(playerLayers.all()).filter((l) => l.place === 'stage')) {
    const el = layer.render(ctx)
    if (el) box.append(el)
  }
  const below = shown(playerLayers.all()).filter((l) => l.place === 'below').map((l) => l.render(ctx))
  if (actions) {
    const buttons = shown(playerActions.all())
    for (const action of buttons) actions.append(action.render(ctx))
    // A recording action whose feature already put the same action in this row as a button (Share, Edit, Export) is
    // for library cards; the More menu leaves it out so nothing is offered twice.
    const inRow = new Set(buttons.map((b) => b.id))
    const more = recordingActions.all().filter((a) => !inRow.has(a.id) && (!a.when || a.when(rec)))
    if (!demo && more.length > 0) actions.append(moreMenu(rec, more))
  }
  const panels = shown(playerPanels.all()).filter((p) => !p.when || p.when(ctx))
  const tabs = panels.length === 0 ? null : sideTabs(rec, panels.map((p) => ({ id: p.id, title: p.title, body: p.render(ctx) })))
  return h('section', { class: 'rv rv-player', 'data-view': kind },
    head,
    rec.summary ? h('p', { class: 'rv-sub rv-summary' }, rec.summary) : null,
    h('div', { class: 'player rv-player-grid' },
      h('div', { class: 'rv-player-main' }, frame, ...below, extra),
      h('aside', { class: 'rv-panel rv-chapters-panel', 'data-player-chapters-panel': '' },
        tabs?.strip ?? h('header', { class: 'rv-panel-head' }, icon('chapters', 14), h('span', { class: 'rv-panel-title' }, 'Chapters'), h('span', { class: 'rv-count' }, String(rec.chapters.length))),
        h('div', { class: 'rv-side-page', 'data-player-side': 'chapters' }, codebaseLine(rec, kind === 'demo'), chapters),
        ...(tabs?.pages ?? []),
      ),
    ),
  )
}

/** The side column's tabs: Chapters first, then each feature's panel. Every page exists from the start; tabs only show one. */
function sideTabs(rec: Recording, pages: { id: string; title: string; body: HTMLElement }[]): { strip: HTMLElement; pages: HTMLElement[] } {
  const all = [{ id: 'chapters', title: `Chapters ${rec.chapters.length}` }, ...pages]
  const bodies = pages.map((p) => h('div', { class: 'rv-side-page', 'data-player-side': p.id, hidden: true }, p.body))
  const buttons = all.map((p, i) => h('button', {
    type: 'button', role: 'tab', class: 'rv-side-tab', 'data-player-tab': p.id, 'aria-selected': String(i === 0),
  }, p.title))
  const strip = h('div', { class: 'rv-panel-head rv-side-tabs', role: 'tablist', 'data-player-tabs': '' }, ...buttons)
  strip.addEventListener('click', (e) => {
    const want = (e.target as HTMLElement).closest<HTMLElement>('[data-player-tab]')?.dataset['playerTab']
    if (!want) return
    for (const b of buttons) b.setAttribute('aria-selected', String(b.dataset['playerTab'] === want))
    const column = strip.parentElement
    for (const page of column?.querySelectorAll<HTMLElement>('[data-player-side]') ?? []) page.hidden = page.dataset['playerSide'] !== want
  })
  return { strip, pages: bodies }
}

/** The More menu: actions features offer on one recording (also on library cards). */
function moreMenu(rec: Recording, list: readonly RecordingAction[]): HTMLElement {
  const items = list.map((a) => h('button', { type: 'button', class: 'rv-menu-item', role: 'menuitem', 'data-recording-action': a.id }, a.label))
  const menu = h('details', { class: 'rv-more', 'data-player-more': '' },
    h('summary', { class: 'rv-btn rv-ghost', 'aria-label': 'More actions' }, icon('more', 14)),
    h('div', { class: 'rv-menu', role: 'menu' }, ...items))
  menu.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-recording-action]')?.dataset['recordingAction']
    const action = list.find((a) => a.id === id)
    if (!action) return
    menu.removeAttribute('open')
    void action.run(rec)
  })
  return menu
}

function captions(video: HTMLVideoElement, src: Src): void {
  video.append(h('track', { kind: 'captions', label: 'Captions', srclang: 'en', src: src('captions.vtt'), default: true }))
  video.append(h('track', { kind: 'chapters', label: 'Chapters', srclang: 'en', src: src('chapters.vtt') }))
}

function walkthroughStage(rec: Recording, src: Src) {
  // No browser controls: the bar under the picture is FormRec's (player-controls.ts).
  const video = h('video', { preload: 'metadata', playsinline: true, src: src(rec.video ?? 'video.webm') }) as HTMLVideoElement
  captions(video, src)
  scanDuration(video)
  const stage = h('div', { class: 'rv-stage rv-player-stage', 'data-player-stage': '' }, h('div', { class: 'rv-stage-screen' }, video))
  return { stage, timeline: new Timeline([{ el: video, offsetMs: 0 }]), extra: null }
}

/** The main picture with the host's camera as a bubble, other cameras as tiles, every microphone heard. */
function tracksStage(rec: Recording, src: Src, demo: boolean, actions: HTMLElement | null) {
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
    const lead = media(main, { class: 'main', playsinline: true }) as HTMLVideoElement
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
    stage = h('div', { class: 'audio-only rv-stage-empty', 'data-stage-audio': '' }, icon('wave', 40), h('strong', {}, 'Audio'),
      h('span', {}, `${tracks.filter((t) => t.kind === 'mic').length} microphones, each on its own track`))
  }
  const box = h('div', { class: 'rv-stage-screen' }, stage)
  for (const t of tracks.filter((x) => x !== main && x !== bubble)) {
    const el = media(t, t.kind === 'mic' ? {} : { class: 'tile', muted: true, playsinline: true })
    lanes.push({ el, offsetMs: t.offsetMs })
    if (t.kind !== 'mic') {
      tiles.push(h('div', { class: 'rv-tile', 'data-track-tile': t.id },
        h('span', { class: 'rv-tile-avatar', 'aria-hidden': 'true' }, icon('person', 22)), el,
        h('span', { class: 'rv-tile-name' }, `${t.person} ${KIND_LABEL[t.kind].toLowerCase()}`)))
    } else el.hidden = true // heard, not shown: an audio recording is played from the control bar
  }
  const handoff = button('Open in FormCut', 'scissors', { class: 'primary rv-cta', 'data-player-formcut': '' })
  const note = h('span', { class: 'rv-note', 'data-player-note': '' })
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
  // Demos keep the library's actions out: no hand-off, no delete.
  if (!demo && actions) actions.prepend(handoff)
  const list = h('ul', { class: 'tracks rv-tracklist', 'data-player-tracks': '' }, ...tracks.map((t) =>
    h('li', { class: 'rv-trackrow', 'data-track': t.id },
      h('span', { class: `rv-track-kind is-${t.kind}` }, icon(t.kind, 14)),
      h('span', { class: 'rv-track-name' }, h('strong', {}, t.person), h('span', {}, `${KIND_LABEL[t.kind]}, ${HOLDS[t.kind]}`)),
      h('span', { class: 'rv-track-time' }, length(t.durationMs), t.offsetMs > 50 ? h('span', {}, `starts at ${clock(t.offsetMs)}`) : null),
      t.complete ? h('span', { class: 'rv-badge is-ok' }, icon('check', 11), 'complete') : h('span', { class: 'rv-badge is-warn' }, icon('warn', 11), 'incomplete'),
      h('a', { class: 'rv-iconbtn', href: src(t.file), download: `${rec.id}-${t.id}-${t.kind === 'mic' ? 'sound-only' : 'no-sound'}.${t.file.endsWith('.mp4') ? 'mp4' : 'webm'}`, title: `Download ${t.person} ${KIND_LABEL[t.kind].toLowerCase()} (${HOLDS[t.kind]})`, 'aria-label': `Download ${t.person} ${t.kind}` }, icon('download', 14)),
    )))
  const extra = h('div', { class: 'rv-player-extra' },
    tiles.length > 0 ? h('div', { class: 'tiles rv-tiles' }, ...tiles) : null,
    demo ? null : note,
    panel('Tracks', 'wave', [list], { 'data-player-tracks-panel': '' }, [h('span', { class: 'rv-count' }, String(tracks.length))]),
  )
  return { stage: h('div', { class: 'rv-stage rv-player-stage', 'data-player-stage': '' }, box), timeline: new Timeline(lanes), extra }
}

const KIND_LABEL: Record<Track['kind'], string> = { screen: 'Screen', camera: 'Camera', mic: 'Microphone' }
/** What each track file holds: the camera and screen files have no sound; Export with sound joins them. */
const HOLDS: Record<Track['kind'], string> = { screen: 'picture only, no sound', camera: 'picture only, no sound', mic: 'sound only' }

function codebaseLine(rec: Recording, demo: boolean): HTMLElement | null {
  const cb = rec.codebase
  if (!cb) return null
  const text = demo
    ? "Code from FormRec's own repository, as it was when this demo was made"
    : `Code at ${cb.commit ? cb.commit.slice(0, 10) : 'an uncommitted tree'}${cb.root ? ` in ${cb.root}` : ''}`
  return h('p', { class: 'rv-codebase', 'data-player-codebase': '' }, icon('code', 12), h('span', {}, text))
}

function chapterItem(rec: Recording, c: Chapter, seek: (ms: number) => void): HTMLElement {
  const go = (): void => seek(c.startMs)
  const stale = c.code.filter((a) => a.status !== 'ok').length
  return h('li', {
    class: 'chapter', 'data-chapter': c.stepId, tabindex: '0', role: 'button', 'aria-label': `Play from ${clock(c.startMs)}: ${c.title}`,
    onclick: go,
    onkeydown: (e) => { const k = (e as KeyboardEvent).key; if (k === 'Enter' || k === ' ') { e.preventDefault(); go() } },
  },
    h('div', { class: 'rv-chapter-head' },
      h('span', { class: 'time rv-time' }, clock(c.startMs)),
      h('strong', { class: 'rv-chapter-title' }, c.title),
      c.code.length ? h('span', { class: `rv-badge${stale ? ' is-warn' : ''}`, title: stale ? `${stale} code anchors no longer match` : 'Code anchors match' }, icon('code', 11), String(c.code.length)) : null,
    ),
    c.say ? h('div', { class: 'rv-chapter-say' }, c.say) : null,
    c.ui?.route || c.pageUrl ? h('div', { class: 'rv-chapter-ui' }, icon('route', 12), h('span', {}, c.ui?.label ?? c.ui?.route ?? c.pageUrl ?? '')) : null,
    c.error ? h('div', { class: 'error rv-chapter-error' }, icon('warn', 12), ` This step failed: ${c.error}`) : null,
    ...c.code.map((a) => anchorBlock(rec, a)),
  )
}

function anchorBlock(rec: Recording, a: Anchor): HTMLElement {
  const where = `${a.path}${a.line ? `:${a.line}${a.endLine && a.endLine !== a.line ? `-${a.endLine}` : ''}` : ''}`
  const repo = safeHref(a.url)
  const root = rec.codebase?.root
  const editor = root && a.status === 'ok' ? `vscode://file/${encodeURI(`${root}/${a.path}`)}${a.line ? `:${a.line}` : ''}` : undefined
  const ok = a.status === 'ok'
  return h('div', { class: 'anchor rv-anchor', 'data-anchor': where, onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() },
    h('div', { class: 'rv-anchor-head' },
      h('span', { class: 'path' }, where, a.symbol ? h('span', { class: 'rv-anchor-symbol' }, ` #${a.symbol}`) : null),
      h('span', { class: `rv-badge ${ok ? 'is-ok status-ok' : 'is-warn status-bad'}`, 'data-anchor-status': a.status }, icon(ok ? 'check' : 'warn', 11), ok ? 'current' : a.status),
    ),
    a.note ? h('div', { class: 'rv-anchor-note' }, a.note) : null,
    a.snippet ? h('pre', {}, a.snippet) : null,
    repo || editor ? h('div', { class: 'rv-anchor-links' },
      repo ? h('a', { href: repo, target: '_blank', rel: 'noopener noreferrer', 'data-anchor-forge': '' }, icon('external', 12), 'Open on the forge') : null,
      editor ? h('a', { href: editor, 'data-anchor-editor': '' }, icon('editor', 12), 'Open in editor') : null,
    ) : null,
  )
}
