import { api, type Anchor, type Chapter, type Froom } from './api.js'
import { clock, h, safeHref } from './dom.js'

export async function playerView(id: string): Promise<HTMLElement> {
  const froom = await api.get(id)
  const video = h('video', { controls: true, preload: 'metadata', src: api.media(id, 'video.webm') }) as HTMLVideoElement
  video.append(h('track', { kind: 'captions', label: 'Captions', srclang: 'en', src: api.media(id, 'captions.vtt'), default: true }))
  video.append(h('track', { kind: 'chapters', label: 'Chapters', srclang: 'en', src: api.media(id, 'chapters.vtt') }))
  const items = froom.chapters.map((c) => chapterItem(froom, c, video))
  // Browser-recorded WebM has no duration index, so seeking fails until the
  // browser has scanned to the end once. Force that scan, then go back.
  video.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(video.duration)) return
    const back = (): void => {
      video.removeEventListener('durationchange', back)
      video.currentTime = 0
    }
    video.addEventListener('durationchange', back)
    video.currentTime = 1e9
  }, { once: true })
  video.addEventListener('timeupdate', () => {
    const ms = video.currentTime * 1000
    froom.chapters.forEach((c, i) => items[i]?.classList.toggle('now', ms >= c.startMs && ms < c.endMs))
  })
  const remove = h('button', {
    onclick: async () => {
      if (!confirm(`Delete "${froom.title}"? This cannot be undone.`)) return
      await api.remove(id)
      location.hash = '#/'
    },
  }, 'Delete')
  return h('section', {},
    h('div', { class: 'row' }, h('h1', {}, froom.title), remove),
    froom.summary ? h('p', { class: 'muted' }, froom.summary) : null,
    codebaseLine(froom),
    h('div', { class: 'player' }, h('div', {}, video), h('ol', { class: 'chapters' }, ...items)),
  )
}

function codebaseLine(froom: Froom): HTMLElement | null {
  const cb = froom.codebase
  if (!cb) return null
  return h('p', { class: 'muted' }, `Code at ${cb.commit ? cb.commit.slice(0, 10) : 'an uncommitted tree'}${cb.root ? ` in ${cb.root}` : ''}`)
}

function chapterItem(froom: Froom, c: Chapter, video: HTMLVideoElement): HTMLElement {
  return h('li', { class: 'chapter', onclick: () => { video.currentTime = c.startMs / 1000; void video.play() } },
    h('div', { class: 'row' }, h('span', { class: 'time' }, clock(c.startMs)), h('strong', {}, c.title)),
    c.say ? h('div', {}, c.say) : null,
    c.ui?.route || c.pageUrl ? h('div', { class: 'muted' }, `UI: ${c.ui?.label ?? c.ui?.route ?? c.pageUrl}`) : null,
    c.error ? h('div', { class: 'error' }, `This step failed: ${c.error}`) : null,
    ...c.code.map((a) => anchorBlock(froom, a)),
  )
}

function anchorBlock(froom: Froom, a: Anchor): HTMLElement {
  const where = `${a.path}${a.line ? `:${a.line}${a.endLine && a.endLine !== a.line ? `-${a.endLine}` : ''}` : ''}`
  const repo = safeHref(a.url)
  const root = froom.codebase?.root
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
