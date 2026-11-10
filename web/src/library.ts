import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { icon, length, when, type IconName } from './view-kit.js'

const SORT_KEY = 'formrec.library.sort'
type Order = 'newest' | 'oldest'

/** The library's order, newest first unless this viewer chose otherwise. */
function savedOrder(): Order {
  try {
    return localStorage.getItem(SORT_KEY) === 'oldest' ? 'oldest' : 'newest'
  } catch {
    return 'newest'
  }
}

/** Recordings by date, as a new list. */
export function sortRecordings(list: readonly Recording[], order: Order): Recording[] {
  const at = (r: Recording): number => new Date(r.createdAt).getTime() || 0
  return [...list].sort((a, b) => (order === 'newest' ? at(b) - at(a) : at(a) - at(b)))
}

/** The kind icon for a recording with no picture, or behind one that is loading. */
function kindIcon(f: Recording): IconName {
  if (f.source === 'agent' || f.mode === 'walkthrough') return 'agent'
  if (f.mode === 'audio') return 'mic'
  if (f.mode === 'screen') return 'screen'
  return 'camera'
}

/** The picture a card shows: the recording's main video at its first second, over the kind icon. */
function thumb(f: Recording): HTMLElement {
  const file = f.video ?? (f.source === 'agent' ? 'video.webm' : undefined)
  const box = h('span', { class: 'rv-thumb', 'data-thumb': f.mode ?? f.source }, h('span', { class: 'rv-thumb-kind' }, icon(kindIcon(f), 28)))
  if (file) {
    const video = h('video', { preload: 'metadata', muted: true, playsinline: true, tabindex: '-1', 'aria-hidden': 'true', src: `${api.media(f.id, file)}#t=0.5` }) as HTMLVideoElement
    video.muted = true
    box.append(video)
  }
  box.append(h('span', { class: 'rv-thumb-len' }, length(f.durationMs)))
  return box
}

function card(f: Recording): HTMLElement {
  const agent = f.source === 'agent'
  const tracks = f.tracks?.length ?? 0
  return h('a', { class: 'card rv-card', href: `#/f/${f.id}`, 'data-recording': f.id },
    thumb(f),
    h('span', { class: 'rv-card-body' },
      h('strong', { class: 'rv-card-title' }, f.title),
      h('span', { class: 'rv-card-meta' }, when(f.createdAt)),
      h('span', { class: 'rv-card-foot' },
        h('span', { class: 'rv-meta-item' }, icon('chapters', 12), `${f.chapters.length} ${f.chapters.length === 1 ? 'chapter' : 'chapters'}`),
        tracks > 0 ? h('span', { class: 'rv-meta-item' }, icon('wave', 12), `${tracks} ${tracks === 1 ? 'track' : 'tracks'}`) : null,
        h('span', { class: `tag rv-tag${agent ? ' is-agent' : ''}`, 'data-source': f.source }, icon(agent ? 'agent' : 'record', 11), agent ? 'made by an agent' : 'recorded'),
      ),
    ),
  )
}

export async function libraryView(): Promise<HTMLElement> {
  const recordings = await api.list()
  let order = savedOrder()
  const grid = h('div', { class: 'cards rv-cards', 'data-library-cards': '' })
  const draw = (): void => { grid.replaceChildren(...sortRecordings(recordings, order).map(card)) }
  const sortButtons = (['newest', 'oldest'] as const).map((o) => {
    const b = h('button', { type: 'button', class: 'rv-seg-item', 'data-sort': o, 'aria-pressed': String(o === order) }, o === 'newest' ? 'Newest first' : 'Oldest first') as HTMLButtonElement
    b.addEventListener('click', () => {
      if (order === o) return
      order = o
      try { localStorage.setItem(SORT_KEY, o) } catch { /* per-viewer convenience only */ }
      sortButtons.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset['sort'] === order)))
      draw()
    })
    return b
  })
  const head = h('header', { class: 'rv-viewhead' },
    h('div', {}, h('h1', {}, 'Library'),
      h('p', { class: 'rv-sub' }, recordings.length === 0 ? 'Nothing recorded on this computer yet.'
        : recordings.length === 1 ? 'One recording on this computer.' : `${recordings.length} recordings on this computer.`)),
    recordings.length > 1 ? h('div', { class: 'rv-seg rv-seg-sm', role: 'group', 'aria-label': 'Sort by date', 'data-library-sort': '' }, icon('sort', 14), ...sortButtons) : null,
  )
  if (recordings.length === 0) {
    return h('section', { class: 'rv rv-library', 'data-view': 'library' }, head,
      h('div', { class: 'rv-empty', 'data-library-empty': '' },
        h('span', { class: 'rv-empty-icon' }, icon('film', 32)),
        h('strong', {}, 'No recordings yet'),
        h('p', {}, 'Record one in the Studio, or ask an agent to make a walkthrough with the formrec MCP server. The demos on Home show what a finished recording looks like.'),
        h('div', { class: 'rv-row' },
          h('a', { class: 'rv-btn rv-btn-primary', href: '#/record', 'data-library-start': '' }, icon('record', 14), 'Open the Studio'),
          h('a', { class: 'rv-btn', href: '#/' }, 'Home and demos')),
      ))
  }
  draw()
  return h('section', { class: 'rv rv-library', 'data-view': 'library' }, head, grid)
}
