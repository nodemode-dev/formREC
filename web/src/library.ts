/**
 * The library: a rail (Videos, History, Archive, Trash, folders and subfolders, spaces, playlists, tags, and the engage
 * feature's Shared with me), a toolbar (search, filters, sort), and one grid with every card drawn
 * once in the view's first frame, the Trash's included. Tabs, folders, filters, search and sort only set each card's
 * hidden flag and CSS order (library-model.ts visibleIds), and text is updated in place, so nothing moves while the
 * view lives. Cards keep `.card` and `[data-recording]`; the sort keeps `[data-library-sort]`; the empty state keeps
 * `[data-library-empty]`. Select many with the checkboxes (shift-click for a range) for the bulk bar; drop video files
 * anywhere on the view to upload them; press ? for the keyboard shortcuts.
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { icon, when } from './view-kit.js'
import { ai, askSeek } from './ai-client.js'
import { thumb } from './library-poster.js'
import { recordingActions, type RecordingAction } from './features/registry.js'
import { libraryDialog, type AskField } from './library-dialog.js'
import { libIcon, type LibIcon } from './library-icons.js'
import { setText, syncKeyed } from './library-keyed.js'
import {
  ALL_SPACE, IMPORT_ACCEPT, IMPORT_EXT, SORTS, allTags, folderTree, libraryApi, rangeBetween, transferTargets, uploadVideo, visibleIds,
  type Entry, type Filters, type Overview, type Placement, type Scope, type SortKey,
} from './library-model.js'

export { sortRecordings } from './library-model.js'

const SORT_KEY = 'formrec.library.sort'
/**
 * Views of other features (R4-19, R3-06); the library draws nothing of theirs. Shared with me is engage's
 * Notifications at its Received tab (videos people recorded for you; the tab is handed over in sessionStorage
 * `formrec.engage.tab`, as engage's own Request a video command does). Shared by me (the share feature's #/shared) and
 * Notifications are in the app's sidebar, so the rail does not repeat them.
 */
export const ENGAGE_ROUTES = { received: '#/notifications', notifications: '#/notifications', sharedByMe: '#/shared' }
export const RECEIVED_TAB = 'received'

/** The library's order, newest first unless this viewer chose otherwise. */
function savedSort(): SortKey {
  try {
    const v = localStorage.getItem(SORT_KEY)
    return SORTS.some((s) => s.id === v) ? (v as SortKey) : 'newest'
  } catch {
    return 'newest'
  }
}

/**
 * Actions other features add to the More menu that the card menu already has (one Duplicate, one Rename): the card's
 * own items call the same routes (edit's duplicate, the one rename), so the registered copies are left out here.
 */
export const CARD_COVERS = new Set(['duplicate', 'documents-rename'])

/** The card menu's own actions; which show depends on the card's state (data-state) and the scope, set by CSS. */
const CARD_ACTIONS: [id: string, label: string, states: string][] = [
  ['rename', 'Rename', 'active archived'],
  ['move', 'Move to a folder or space', 'active archived'],
  ['space', 'Add to a space', 'active'],
  ['unshare', 'Remove from this space', 'active'],
  ['tag', 'Tags', 'active archived'],
  ['playlist', 'Add to a playlist', 'active'],
  ['duplicate', 'Duplicate', 'active archived'],
  ['download', 'Download', 'active archived'],
  ['transfer', 'Move to another library', 'active archived'],
  ['archive', 'Archive', 'active'],
  ['unarchive', 'Unarchive', 'archived'],
  ['trash', 'Move to Trash', 'active archived'],
  ['restore', 'Restore', 'trash'],
  ['purge', 'Delete for good', 'trash'],
]

function card(e: Entry, extra: readonly RecordingAction[], poster: number | undefined): HTMLElement {
  const f = e.rec
  const agent = f.source === 'agent'
  const tracks = f.tracks?.length ?? 0
  // The library's everyday actions, then what other features offer, then archive and the Trash last, apart.
  const own = ([id, label, states]: (typeof CARD_ACTIONS)[number]): HTMLElement => h('button', { type: 'button', class: 'rv-menu-item', role: 'menuitem', 'data-library-action': id, 'data-states': states }, label)
  const split = CARD_ACTIONS.findIndex(([id]) => id === 'archive')
  const sep = (): HTMLElement => h('span', { class: 'rv-menu-sep', role: 'separator', 'data-states': 'active archived' })
  const theirs = extra.filter((a) => !a.when || a.when(f)).map((a) => a.row?.(f) ?? h('button', { type: 'button', class: 'rv-menu-item', role: 'menuitem', 'data-recording-action': a.id, 'data-states': 'active archived' }, a.label))
  const items = [
    ...CARD_ACTIONS.slice(0, split).map(own),
    ...(theirs.length ? [sep(), ...theirs] : []),
    sep(),
    ...CARD_ACTIONS.slice(split).map(own),
  ]
  return h('div', { class: 'card rv-card lib-card', 'data-recording': f.id, 'data-state': e.trashed ? 'trash' : 'active', draggable: 'true' },
    h('a', { class: 'lib-card-link', href: `#/f/${f.id}`, draggable: 'false', 'data-library-open': '' },
      thumb(f, poster),
      h('span', { class: 'rv-card-body' },
        h('strong', { class: 'rv-card-title', 'data-library-title': '' }, f.title),
        h('span', { class: 'rv-card-meta', 'data-library-meta': '' }, when(f.createdAt)),
        h('span', { class: 'rv-card-foot lib-foot' },
          h('span', { class: 'rv-meta-item' }, icon('chapters', 12), `${f.chapters.length} ${f.chapters.length === 1 ? 'chapter' : 'chapters'}`),
          tracks > 0 ? h('span', { class: 'rv-meta-item' }, icon('wave', 12), `${tracks} ${tracks === 1 ? 'track' : 'tracks'}`) : null,
          h('span', { class: `tag rv-tag${agent ? ' is-agent' : ''}`, 'data-source': f.source }, icon(agent ? 'agent' : 'record', 11), agent ? 'made by an agent' : 'recorded'),
        ),
        h('span', { class: 'lib-note', 'data-library-note': '' }),
      ),
    ),
    h('label', { class: 'lib-check' }, h('input', { type: 'checkbox', 'data-library-select': '', 'aria-label': `Select ${f.title}` })),
    // The freshness check's verdict (src/wtdiff): drawn over the picture, out of the flow, empty until a check says so.
    agent ? h('span', { class: 'lib-fresh', 'data-library-fresh': '', 'data-fresh': '', title: 'The last check found this walkthrough no longer matches the site' }) : null,
    h('details', { class: 'rv-more lib-more', 'data-library-card-menu': '' },
      h('summary', { class: 'lib-more-button', 'aria-label': 'Actions' }, icon('more', 14)),
      h('div', { class: 'rv-menu lib-menu', role: 'menu' }, ...items)),
  )
}

type Act = (ids: string[]) => Promise<void> | void

const emptyOverview = (): Overview => ({
  org: { folders: [], spaces: [], placements: {}, pinnedTags: [] }, playlists: [], history: { entries: [], views: {} },
  settings: { trashDays: 30, watchFolders: [] }, trash: [], tools: { ffmpeg: false, ffprobe: false },
})

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
const SHORTCUTS = [
  '/ search, Escape clears the search or the selection',
  'Arrow keys or J and K move between cards, Enter opens one',
  'X selects the card in focus; Shift-click selects a range; Ctrl or Cmd + A selects every card shown',
  'M moves, T tags, P adds to a playlist, R renames, E archives or unarchives',
  'Delete or # moves to the Trash (restorable)',
  'U uploads videos (or drop them anywhere on the library), ? shows this list',
]

function scopeKey(s: Scope): string {
  if (s.folderId) return `folder:${s.folderId}`
  if (s.spaceId) return `space:${s.spaceId}`
  if (s.playlistId) return `playlist:${s.playlistId}`
  if (s.tag) return `tag:${s.tag}`
  return s.tab
}

function scopeOf(key: string): Scope {
  const [kind, ...rest] = key.split(':')
  const value = rest.join(':')
  if (kind === 'folder') return { tab: 'videos', folderId: value }
  if (kind === 'space') return { tab: 'videos', spaceId: value }
  if (kind === 'playlist') return { tab: 'videos', playlistId: value }
  if (kind === 'tag') return { tab: 'videos', tag: value }
  return { tab: (['videos', 'history', 'archive', 'trash'] as const).find((t) => t === kind) ?? 'videos' }
}

export async function libraryView(initial: Partial<Scope> = {}): Promise<HTMLElement> {
  const [list, first, zoomIds] = await Promise.all([api.list(), libraryApi.overview().catch(() => emptyOverview()), libraryApi.zoomIds()])
  let ov = first
  const entries = new Map<string, Entry>()
  for (const rec of list) entries.set(rec.id, { rec, trashed: false })
  for (const t of ov.trash) if (!entries.has(t.recording.id)) entries.set(t.recording.id, { rec: t.recording, trashed: true })
  let scope: Scope = { tab: 'videos', ...initial }
  const filters: Filters = { source: '', kind: '', imported: false }
  let sort = savedSort()
  let hits: Map<string, number> | null = null
  const snippets = new Map<string, string>()
  /** Search inside recordings: the moment (ms) of the best hit in each recording; opening the card seeks the player there. */
  const moments = new Map<string, number>()
  let shown: string[] = []
  const selected = new Set<string>()
  let anchor: string | undefined
  const extra = recordingActions.all().filter((a) => !a.id.startsWith('library-') && !CARD_COVERS.has(a.id))
  const dialog = libraryDialog()
  const leave = new AbortController()
  window.addEventListener('formrec:leave', () => leave.abort(), { once: true })
  const signal = leave.signal

  // The grid: every card, drawn once. -----------------------------------------------------------------------------
  const cards = new Map<string, HTMLElement>()
  const grid = h('div', { class: 'cards rv-cards lib-cards', 'data-library-cards': '' })
  const addCard = (e: Entry): void => {
    const c = card(e, extra, ov.posters?.[e.rec.id])
    cards.set(e.rec.id, c)
    grid.append(c)
  }
  for (const e of entries.values()) addCard(e)

  // Status, empty state and the bars. -----------------------------------------------------------------------------
  const status = h('span', { class: 'lib-status', 'data-library-status': '', role: 'status', 'aria-live': 'polite' })
  const say = (text: string): void => setText(status, text)
  const fail = (error: unknown): void => say((error as Error).message)
  const empty = h('div', { class: 'rv-empty lib-empty', 'data-library-empty': '', hidden: true },
    h('span', { class: 'rv-empty-icon' }, icon('film', 32)),
    h('strong', { 'data-library-empty-title': '' }, 'No recordings yet'),
    h('p', { 'data-library-empty-text': '' }, ''),
    h('div', { class: 'rv-row', 'data-library-empty-actions': '' },
      h('a', { class: 'rv-btn rv-btn-primary', href: '#/record', 'data-library-start': '' }, icon('record', 14), 'Open the Studio'),
      h('button', { type: 'button', class: 'rv-btn', 'data-library-upload': '' }, libIcon('upload', 14), 'Upload videos'),
      h('a', { class: 'rv-btn', href: '#/' }, 'Home and demos')))

  const bulkCount = h('strong', { 'data-library-bulk-count': '' }, '')
  const BULK: [string, string, string][] = [
    ['move', 'Move', 'videos archive'], ['space', 'Add to space', 'videos'], ['tag', 'Tag', 'videos archive'], ['playlist', 'Playlist', 'videos'],
    ['archive', 'Archive', 'videos history'], ['unarchive', 'Unarchive', 'archive'], ['download', 'Download', 'videos archive history'],
    ['transfer', 'Other library', 'videos archive'], ['trash', 'Trash', 'videos archive history'], ['restore', 'Restore', 'trash'], ['purge', 'Delete for good', 'trash'],
  ]
  const bulkButtons = BULK.map(([id, label, tabs]) => h('button', { type: 'button', class: `rv-btn rv-btn-sm${id === 'purge' ? ' lib-btn-danger' : ''}`, 'data-library-bulk': id, 'data-tabs': tabs }, label))
  const bulk = h('div', { class: 'lib-bulk', 'data-library-bulk-bar': '', hidden: true, role: 'toolbar', 'aria-label': 'Selected recordings' },
    libIcon('select', 16), bulkCount, ...bulkButtons,
    h('button', { type: 'button', class: 'rv-btn rv-btn-sm rv-ghost', 'data-library-bulk': 'clear', 'aria-label': 'Clear the selection' }, libIcon('close', 14)))

  const uploadList = h('ul', { class: 'lib-uploads-list', 'data-library-uploads-list': '' })
  const uploads = h('div', { class: 'lib-uploads', 'data-library-uploads': '', hidden: true },
    h('header', { class: 'lib-uploads-head' }, libIcon('upload', 14), h('span', {}, 'Uploads'),
      h('button', { type: 'button', class: 'rv-btn rv-btn-sm rv-ghost', 'data-library-uploads-close': '', 'aria-label': 'Close' }, libIcon('close', 12))),
    uploadList)
  const drop = h('div', { class: 'lib-drop', 'data-library-drop': '', hidden: true }, libIcon('upload', 32), h('strong', {}, 'Drop videos to add them to the library'), h('span', {}, 'MP4, MOV, WebM, M4V, WMV or AVI'))
  const fileInput = h('input', { type: 'file', multiple: true, accept: IMPORT_ACCEPT, class: 'lib-file', 'data-library-file': '', tabindex: '-1', 'aria-hidden': 'true' }) as HTMLInputElement

  // The rail. ---------------------------------------------------------------------------------------------------
  const railButton = (key: string, label: string, ic: LibIcon, depth = 0): HTMLElement => {
    const b = h('button', { type: 'button', class: 'lib-rail-item', 'data-library-scope': key, 'aria-pressed': 'false' },
      libIcon(ic, 15), h('span', { class: 'lib-rail-label', 'data-library-label': '' }, label), h('span', { class: 'lib-rail-count', 'data-library-count': '' }, ''))
    if (depth > 0) b.style.setProperty('--lib-depth', String(Math.min(depth, 6)))
    return b
  }
  const fixed = [railButton('videos', 'Videos', 'videos'), railButton('history', 'History', 'history'), railButton('archive', 'Archive', 'archive'), railButton('trash', 'Trash', 'trash' as LibIcon)]
  fixed[3]!.replaceChild(icon('trash', 15), fixed[3]!.firstChild!)
  const folderList = h('div', { class: 'lib-rail-list', 'data-library-folders': '' })
  const spaceList = h('div', { class: 'lib-rail-list', 'data-library-spaces': '' })
  const playlistList = h('div', { class: 'lib-rail-list', 'data-library-playlists': '' })
  const tagList = h('div', { class: 'lib-rail-list', 'data-library-tags': '' })
  const section = (title: string, kind: string, listEl: HTMLElement): HTMLElement => h('div', { class: 'lib-rail-section' },
    h('div', { class: 'lib-rail-head' }, h('span', {}, title),
      kind ? h('button', { type: 'button', class: 'lib-rail-add', 'data-library-new': kind, 'aria-label': `New ${kind}` }, libIcon('plus', 13)) : ''),
    listEl)
  const rail = h('nav', { class: 'lib-rail', 'data-library-rail': '', 'aria-label': 'Library' },
    ...fixed,
    section('Folders', 'folder', folderList),
    section('Spaces', 'space', spaceList),
    h('a', { class: 'lib-rail-item', href: '#/library/team', 'data-library-link': 'team' }, libIcon('space', 15), h('span', { class: 'lib-rail-label' }, 'Team')),
    section('Playlists', 'playlist', playlistList),
    section('Tags', '', tagList),
    h('div', { class: 'lib-rail-section' }, h('div', { class: 'lib-rail-head' }, h('span', {}, 'For you')),
      h('a', { class: 'lib-rail-item', href: ENGAGE_ROUTES.received, 'data-library-link': 'received', 'data-engage-tab': RECEIVED_TAB }, libIcon('inbox', 15), h('span', { class: 'lib-rail-label' }, 'Shared with me')),
    ))
  // Shared (the share feature's list of your links) and Notifications are in the app's sidebar already, under Share
  // and follow; the rail has only what the sidebar does not: the videos people recorded for you.
  // Shared with me opens engage's Notifications at Received; a plain link cannot say which tab, so it is set first.
  rail.addEventListener('click', (e) => {
    const tab = (e.target as HTMLElement).closest<HTMLElement>('[data-engage-tab]')?.dataset['engageTab']
    if (tab) { try { sessionStorage.setItem('formrec.engage.tab', tab) } catch { /* storage refused: All is shown */ } }
  })

  const updateButton = (el: HTMLElement, label: string): void => setText(el.querySelector('[data-library-label]'), label)
  const syncRail = (): void => {
    const org = ov.org
    syncKeyed(folderList, folderTree(org).map(({ folder, depth }) => ({ key: `folder:${folder.id}`, value: { label: folder.name, depth } })),
      (v, key) => railButton(key, v.label, 'folder', v.depth), (el, v) => updateButton(el, v.label))
    const spaceItems = [{ key: `space:${ALL_SPACE}`, value: { label: 'All of this computer', depth: 0, ic: 'space' as LibIcon } }]
    for (const s of org.spaces) {
      spaceItems.push({ key: `space:${s.id}`, value: { label: s.archived ? `${s.name} (archived)` : s.name, depth: 0, ic: 'space' } })
      for (const { folder, depth } of folderTree(org, s.id)) spaceItems.push({ key: `folder:${folder.id}`, value: { label: folder.name, depth: depth + 1, ic: 'folder' } })
    }
    syncKeyed(spaceList, spaceItems, (v, key) => railButton(key, v.label, v.ic, v.depth), (el, v) => updateButton(el, v.label))
    syncKeyed(playlistList, ov.playlists.map((p) => ({ key: `playlist:${p.id}`, value: p.name })), (v, key) => railButton(key, v, 'playlist'), updateButton)
    syncKeyed(tagList, allTags(org).map((t) => ({ key: `tag:${t}`, value: org.pinnedTags.includes(t) ? `#${t} (pinned)` : `#${t}` })), (v, key) => railButton(key, v, 'tag'), updateButton)
    const current = scopeKey(scope)
    const all = [...entries.values()]
    const none: Filters = { source: '', kind: '', imported: false }
    for (const b of rail.querySelectorAll<HTMLElement>('[data-library-scope]')) {
      const key = b.dataset['libraryScope']!
      b.setAttribute('aria-pressed', String(key === current))
      setText(b.querySelector('[data-library-count]'), String(visibleIds(all, scopeOf(key), none, 'newest', ov, null).length))
    }
  }

  // The toolbar and the scope row. ----------------------------------------------------------------------------------
  const search = h('input', { type: 'search', class: 'lib-search-input', placeholder: 'Search titles, tags, chapters, transcripts and comments', 'data-library-search': '', 'aria-label': 'Search the library' }) as HTMLInputElement
  const select = (name: string, label: string, options: [string, string][]): HTMLSelectElement =>
    h('select', { class: 'lib-select', 'data-library-filter': name, 'aria-label': label }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
  const sourceFilter = select('source', 'Made by', [['', 'Anyone'], ['person', 'Recorded'], ['agent', 'Made by an agent']])
  const kindFilter = select('kind', 'Kind', [['', 'Every kind'], ['screen', 'Screen'], ['camera', 'Camera'], ['audio', 'Audio'], ['walkthrough', 'Walkthrough']])
  const importedBox = h('input', { type: 'checkbox', 'data-library-filter': 'imported' }) as HTMLInputElement
  const zoomBox = h('input', { type: 'checkbox', 'data-library-filter': 'zoom' }) as HTMLInputElement
  /** The Zoom filter's ids: read again with every reload and whenever the filter is turned on, so it follows imports. */
  let zoomSet = zoomIds
  const refreshZoom = (ids: Set<string>): void => { zoomSet = ids; if (filters.zoom) filters.zoom = zoomSet }
  const insideBox = h('input', { type: 'checkbox', 'data-library-inside': '', 'aria-label': 'Search inside recordings' }) as HTMLInputElement
  const sortButtons = SORTS.map((s) => h('button', { type: 'button', class: 'rv-seg-item', 'data-sort': s.id, 'aria-pressed': String(s.id === sort) }, s.label))
  const toolbar = h('div', { class: 'lib-toolbar', 'data-library-toolbar': '' },
    h('label', { class: 'lib-search' }, libIcon('search', 15), search),
    sourceFilter, kindFilter,
    h('label', { class: 'lib-check-filter' }, importedBox, h('span', {}, 'Imported')),
    h('label', { class: 'lib-check-filter', title: 'Meetings imported from the Zoom cloud (Settings, Integrations, Zoom)' }, zoomBox, h('span', {}, 'Zoom meetings')),
    h('label', { class: 'lib-check-filter lib-inside', title: 'Also find what was said or shown, by words and by meaning, and open the video at that moment' }, insideBox, h('span', {}, 'Search inside recordings')),
    h('div', { class: 'rv-seg rv-seg-sm lib-sort', role: 'group', 'aria-label': 'Sort', 'data-library-sort': '' }, icon('sort', 14), ...sortButtons))

  const SCOPE_ACTIONS: [string, string, string][] = [
    ['subfolder', 'New subfolder', 'folder'], ['folder-rename', 'Rename', 'folder'], ['folder-move', 'Move', 'folder'], ['folder-delete', 'Delete folder', 'folder'],
    ['space-sync', 'Sync now', 'space'], ['space-admin', 'Space settings', 'space'], ['space-delete', 'Delete space', 'space'],
    ['playlist-play', 'Play in order', 'playlist'], ['playlist-edit', 'Edit', 'playlist'], ['playlist-delete', 'Delete', 'playlist'],
    ['tag-pin', 'Pin tag', 'tag'], ['history-clear', 'Clear history', 'history'], ['trash-empty', 'Empty Trash', 'trash'],
  ]
  const scopeButtons = SCOPE_ACTIONS.map(([id, label, kind]) => h('button', { type: 'button', class: `rv-btn rv-btn-sm${/delete|empty/.test(id) ? ' lib-btn-danger' : ''}`, 'data-library-scope-action': id, 'data-for': kind, hidden: true }, label))
  const whereTitle = h('h2', { class: 'lib-where-title', 'data-library-where-title': '' }, 'Videos')
  const whereSub = h('span', { class: 'lib-where-sub', 'data-library-where-sub': '' }, '')
  const where = h('div', { class: 'lib-where', 'data-library-where': '' }, h('div', { class: 'lib-where-text' }, whereTitle, whereSub), status, h('div', { class: 'lib-where-actions' }, ...scopeButtons))

  const summary = h('p', { class: 'rv-sub', 'data-library-summary': '' }, '')
  const head = h('header', { class: 'rv-viewhead' },
    h('div', {}, h('h1', {}, 'Library'), summary),
    h('div', { class: 'rv-row lib-head-actions' },
      h('button', { type: 'button', class: 'rv-btn rv-btn-primary', 'data-library-upload': '' }, libIcon('upload', 14), 'Upload videos'),
      h('button', { type: 'button', class: 'rv-btn', 'data-library-import-folder': '' }, libIcon('folder', 14), 'Import a folder'),
      h('button', { type: 'button', class: 'rv-btn', 'data-library-export': '' }, libIcon('export', 14), 'Export'),
      h('button', { type: 'button', class: 'rv-btn rv-ghost', 'data-library-keys': '', 'aria-label': 'Keyboard shortcuts' }, libIcon('keys', 14))))

  // Applying the state in place. --------------------------------------------------------------------------------------
  const placementNote = (id: string): string => {
    const p = ov.org.placements[id]
    if (!p) return ''
    const spaces = p.spaces.map((s) => (s === ALL_SPACE ? 'All' : ov.org.spaces.find((x) => x.id === s)?.name ?? s))
    const folder = ov.org.folders.find((f) => f.id === p.folderId)?.name
    return [folder ? `in ${folder}` : '', spaces.length ? `shared to ${spaces.join(', ')}` : '', p.tags.map((t) => `#${t}`).join(' ')].filter(Boolean).join(' . ')
  }
  const dates = new Map<string, string>()
  const date = (iso: string): string => {
    let s = dates.get(iso)
    if (s === undefined) { s = when(iso); dates.set(iso, s) }
    return s
  }
  /** What a card shows, as one string: a card is touched only when this changed. */
  const drawn = new Map<string, string>()
  const updateCard = (id: string, trashedAt: string | undefined): void => {
    const el = cards.get(id)
    const e = entries.get(id)
    if (!el || !e) return
    const p = ov.org.placements[id]
    const state = e.trashed ? 'trash' : p?.archivedAt ? 'archived' : 'active'
    const views = ov.history.views[id] ?? 0
    const meta = state === 'trash' ? `In the Trash since ${date(trashedAt ?? '')}`
      : state === 'archived' ? `Archived ${date(p?.archivedAt ?? '')}` : `${date(e.rec.createdAt)}${views ? `, ${plural(views, 'view')}` : ''}`
    const note = (hits && snippets.get(id)) || placementNote(id)
    const on = selected.has(id)
    const fresh = ov.stale?.[id] ?? ''
    const sig = `${state}\u0000${on}\u0000${e.rec.title}\u0000${meta}\u0000${note}\u0000${fresh}`
    if (drawn.get(id) === sig) return
    drawn.set(id, sig)
    if (el.dataset['state'] !== state) el.dataset['state'] = state
    el.toggleAttribute('data-selected', on)
    const box = el.querySelector<HTMLInputElement>('[data-library-select]')
    if (box && box.checked !== on) box.checked = on
    setText(el.querySelector('[data-library-title]'), e.rec.title)
    setText(el.querySelector('[data-library-meta]'), meta)
    setText(el.querySelector('[data-library-note]'), note)
    const badge = el.querySelector<HTMLElement>('[data-library-fresh]')
    if (badge) {
      badge.dataset['fresh'] = fresh
      setText(badge, fresh === 'broken' ? 'Broken' : fresh === 'stale' ? 'Out of date' : '')
    }
  }
  const updateWhere = (): void => {
    const key = scopeKey(scope)
    const [kind] = key.split(':')
    const folder = ov.org.folders.find((f) => f.id === scope.folderId)
    const space = ov.org.spaces.find((s) => s.id === scope.spaceId)
    const playlist = ov.playlists.find((p) => p.id === scope.playlistId)
    const titles: Record<string, string> = { videos: 'Videos', history: 'History', archive: 'Archive', trash: 'Trash' }
    setText(whereTitle, folder?.name ?? (scope.spaceId === ALL_SPACE ? 'All of this computer' : space?.name) ?? playlist?.name ?? (scope.tag ? `#${scope.tag}` : titles[scope.tab] ?? 'Videos'))
    const subs: Record<string, string> = {
      videos: 'Everything on this computer that is not archived or in the Trash.',
      history: 'What you watched, newest first.',
      archive: 'Hidden from Videos until unarchived; nothing is deleted.',
      trash: ov.settings.trashDays > 0 ? `Restore anything here. Deleted for good after ${plural(ov.settings.trashDays, 'day')} (Settings).` : 'Restore anything here. Kept until you empty the Trash.',
    }
    setText(whereSub, folder ? (folder.spaceId ? 'A folder in a space' : 'A folder in your library')
      : scope.spaceId === ALL_SPACE ? 'Every recording shared to everyone using FormREC on this computer. Membership is fixed.'
      : space ? `${space.visibility === 'open' ? 'Open' : 'Closed'} space, ${plural(space.members.length, 'member')}${space.kind === 'synced' ? `, synced through ${space.syncPath ?? ''}` : ', on this computer'}${space.archived ? ', archived' : ''}`
      : playlist ? (playlist.description || `${plural(playlist.items.length, 'recording')}, played in order`)
      : scope.tag ? 'Recordings with this tag' : subs[scope.tab] ?? '')
    for (const b of scopeButtons) {
      const id = b.dataset['libraryScopeAction']
      let show = b.dataset['for'] === kind
      if (show && id?.startsWith('space') && scope.spaceId === ALL_SPACE) show = false
      if (show && id === 'space-sync') show = space?.kind === 'synced'
      if (id === 'tag-pin' && scope.tag) setText(b, ov.org.pinnedTags.includes(scope.tag) ? 'Unpin tag' : 'Pin tag')
      if (b.hidden === show) b.hidden = !show
    }
    grid.dataset['scope'] = kind ?? 'videos'
    grid.toggleAttribute('data-in-space', Boolean(scope.spaceId && scope.spaceId !== ALL_SPACE))
  }
  const updateBulk = (): void => {
    for (const id of [...selected]) if (!cards.has(id)) selected.delete(id)
    bulk.hidden = selected.size === 0
    grid.toggleAttribute('data-selecting', selected.size > 0)
    setText(bulkCount, `${selected.size} selected`)
    for (const b of bulkButtons) {
      const show = (b.dataset['tabs'] ?? '').split(' ').includes(scope.tab)
      if (b.hidden === show) b.hidden = !show
    }
  }
  const apply = (): void => {
    shown = visibleIds([...entries.values()], scope, filters, sort, ov, hits)
    const at = new Map(shown.map((id, i) => [id, i]))
    const trashedAt = new Map(ov.trash.map((t) => [t.recording.id, t.trashedAt]))
    for (const [id, el] of cards) {
      const i = at.get(id)
      const hide = i === undefined
      if (el.hidden !== hide) el.hidden = hide
      if (!hide && el.style.order !== String(i)) el.style.order = String(i)
      updateCard(id, trashedAt.get(id))
    }
    const active = list.length === 0 && [...entries.values()].every((e) => e.trashed)
    empty.hidden = shown.length > 0
    setText(empty.querySelector('[data-library-empty-title]'), hits ? 'Nothing matches' : active && scope.tab === 'videos' ? 'No recordings yet' : scope.tab === 'trash' ? 'The Trash is empty' : 'Nothing here yet')
    setText(empty.querySelector('[data-library-empty-text]'), hits ? 'Try other words, or clear the search. Search looks in titles, tags, folders, spaces, chapters, summaries, transcripts and comments.'
      : active && scope.tab === 'videos' ? 'Record one in the Studio, upload videos you already have, or ask an agent to make a walkthrough with the formrec MCP server. The demos on Home show what a finished recording looks like.'
      : scope.tab === 'trash' ? 'Recordings you move to the Trash wait here until you restore them or they are deleted for good.'
      : 'Move recordings here from their card menu, or drag cards onto a folder, space or playlist in the rail.')
    const actions = empty.querySelector<HTMLElement>('[data-library-empty-actions]')
    if (actions) actions.hidden = !(active && scope.tab === 'videos' && !hits)
    const live = [...entries.values()].filter((e) => !e.trashed).length
    setText(summary, live === 0 ? 'Nothing recorded on this computer yet.' : live === 1 ? 'One recording on this computer.' : `${live} recordings on this computer.`)
    updateWhere()
    updateBulk()
    syncRail()
  }

  /** Read the library again after a change: existing cards are kept and updated, new ones appended, gone ones removed. */
  const reload = async (): Promise<void> => {
    const [fresh, next, zoomNow] = await Promise.all([api.list(), libraryApi.overview(), libraryApi.zoomIds()])
    ov = next
    refreshZoom(zoomNow)
    const seen = new Set<string>()
    const take = (rec: Recording, trashed: boolean): void => {
      if (seen.has(rec.id)) return
      seen.add(rec.id)
      const e = entries.get(rec.id)
      if (e) { e.rec = rec; e.trashed = trashed } else { const n = { rec, trashed }; entries.set(rec.id, n); addCard(n) }
    }
    for (const rec of fresh) take(rec, false)
    for (const t of ov.trash) take(t.recording, true)
    for (const id of [...entries.keys()]) if (!seen.has(id)) { entries.delete(id); cards.get(id)?.remove(); cards.delete(id); selected.delete(id) }
    list.splice(0, list.length, ...fresh)
    apply()
  }
  const run = async (work: () => Promise<string | void>): Promise<void> => {
    try {
      const msg = await work()
      await reload()
      if (msg) say(msg)
    } catch (error) {
      fail(error)
    }
  }

  /**
   * Show a change before the server confirms it, in the same frame as the click (a layout change that follows input
   * at once is the person's own doing); the reload after the server answers then finds nothing left to move.
   */
  const optimistic = (ids: string[], change: (p: Placement, e: Entry) => void): void => {
    for (const id of ids) {
      const e = entries.get(id)
      if (!e) continue
      const p = (ov.org.placements[id] ??= { spaces: [], tags: [] })
      change(p, e)
    }
    selected.clear()
    apply()
  }

  // Dialog helpers. -------------------------------------------------------------------------------------------------
  const em = ' '
  const folderOptions = (prefix = 'folder:'): { value: string; label: string }[] => [
    ...folderTree(ov.org).map(({ folder, depth }) => ({ value: `${prefix}${folder.id}`, label: `${em.repeat(depth)}${folder.name}` })),
    ...ov.org.spaces.filter((s) => !s.archived).flatMap((s) => [
      { value: `space:${s.id}`, label: `Space: ${s.name}` },
      ...folderTree(ov.org, s.id).map(({ folder, depth }) => ({ value: `${prefix}${folder.id}`, label: `${em.repeat(depth + 1)}${folder.name}` })),
    ]),
  ]
  const spaceOptions = (): { value: string; label: string }[] => [{ value: ALL_SPACE, label: 'All of this computer' }, ...ov.org.spaces.filter((s) => !s.archived).map((s) => ({ value: s.id, label: s.name }))]
  const titleOf = (ids: string[]): string => (ids.length === 1 ? `"${entries.get(ids[0]!)?.rec.title ?? ids[0]}"` : plural(ids.length, 'recording'))
  const csv = (s: string | undefined): string[] => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean)

  const acts: Record<string, Act> = {
    rename: async (ids) => {
      const id = ids[0]
      const e = id ? entries.get(id) : undefined
      if (!id || !e) return
      const v = await dialog.ask({ title: 'Rename', fields: [{ name: 'title', label: 'Title', value: e.rec.title }], ok: 'Rename' })
      if (v?.['title']) await run(async () => { await libraryApi.put(`title/${id}`, { title: v['title'] }); return 'Renamed.' })
    },
    move: async (ids) => {
      const v = await dialog.ask({
        title: `Move ${titleOf(ids)}`, intro: 'A recording sits in one folder. Moving into a space takes it out of other spaces; it stays in your Videos.', ok: 'Move',
        fields: [
          { name: 'to', label: 'To', type: 'select', value: scope.folderId ? `folder:${scope.folderId}` : 'top', options: [{ value: 'top', label: 'The top of my library' }, ...folderOptions()] },
          { name: 'newFolder', label: 'Or a new folder inside it', placeholder: 'Folder name' },
        ],
      })
      if (!v) return
      await run(async () => {
        const [kind, target] = (v['to'] ?? 'top').split(':')
        let folderId = kind === 'folder' ? target : undefined
        const spaceId = kind === 'space' ? target : undefined
        if (v['newFolder']?.trim()) folderId = (await libraryApi.post<{ id: string }>('folders', { name: v['newFolder'].trim(), parentId: folderId, spaceId })).id
        await libraryApi.post('place', { ids, folderId, spaceId, mode: 'move' })
        return `Moved ${titleOf(ids)}.`
      })
    },
    space: async (ids) => {
      const v = await dialog.ask({ title: `Add ${titleOf(ids)} to a space`, intro: 'Adding shares a recording to one more space and keeps it where it is.', ok: 'Add', fields: [{ name: 'space', label: 'Space', type: 'select', options: spaceOptions() }] })
      if (v?.['space']) await run(async () => { await libraryApi.post('place', { ids, spaceId: v['space'], mode: 'add' }); return `Added ${titleOf(ids)} to the space.` })
    },
    unshare: async (ids) => {
      if (!scope.spaceId) return
      const spaceId = scope.spaceId
      await run(async () => { await libraryApi.post('unshare', { ids, spaceId }); return `Removed ${titleOf(ids)} from this space.` })
    },
    tag: async (ids) => {
      const one = ids.length === 1 ? ov.org.placements[ids[0]!]?.tags ?? [] : []
      const v = await dialog.ask({
        title: `Tags for ${titleOf(ids)}`, ok: 'Save',
        fields: ids.length === 1
          ? [{ name: 'tags', label: 'Tags, separated by commas', value: one.join(', '), placeholder: 'onboarding, q4' }]
          : [{ name: 'add', label: 'Add tags', placeholder: 'onboarding, q4' }, { name: 'remove', label: 'Remove tags' }],
      })
      if (!v) return
      await run(async () => {
        if (ids.length === 1) {
          const want = csv(v['tags']).map((t) => t.replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-'))
          await libraryApi.post('tags', { ids, add: want, remove: one.filter((t) => !want.includes(t)) })
        } else {
          await libraryApi.post('tags', { ids, add: csv(v['add']), remove: csv(v['remove']) })
        }
        return 'Tags saved.'
      })
    },
    playlist: async (ids) => {
      const v = await dialog.ask({
        title: `Add ${titleOf(ids)} to a playlist`, ok: 'Add',
        fields: [
          { name: 'playlist', label: 'Playlist', type: 'select', options: [...ov.playlists.map((p) => ({ value: p.id, label: p.name })), { value: '', label: 'A new playlist' }] },
          { name: 'name', label: 'New playlist name', placeholder: 'Onboarding, in order' },
        ],
      })
      if (!v) return
      await run(async () => {
        if (v['playlist']) await libraryApi.patch(`playlists/${v['playlist']}`, { add: ids })
        else await libraryApi.post('playlists', { name: v['name']?.trim() || 'Playlist', items: ids })
        return `Added ${titleOf(ids)} to the playlist.`
      })
    },
    duplicate: async (ids) => {
      await run(async () => {
        for (const id of ids) await libraryApi.duplicate(id)
        return ids.length === 1 ? 'Duplicated. The copy is "Copy of" the title, without views or comments.' : `Duplicated ${titleOf(ids)}.`
      })
    },
    download: (ids) => {
      const rec = ids.length === 1 ? entries.get(ids[0]!)?.rec : undefined
      const href = rec?.video ? api.media(rec.id, rec.video) : libraryApi.exportZip(ids)
      const a = h('a', { href, download: rec?.video ? `${rec.title.replace(/[^\w .-]+/g, '').trim() || rec.id}${rec.video.slice(rec.video.lastIndexOf('.'))}` : '' })
      a.click()
      say(rec?.video ? 'Downloading the video.' : `Downloading ${titleOf(ids)} as a zip.`)
    },
    transfer: async (ids) => {
      let profiles: { value: string; label: string }[] = []
      try {
        profiles = transferTargets(await api.json<unknown>('/api/workspace/profiles', 'GET'))
      } catch {
        // no workspace profiles: a path is enough
      }
      const fields: AskField[] = [
        ...(profiles.length ? [{ name: 'profile', label: 'Library', type: 'select' as const, options: [...profiles, { value: '', label: 'Another folder' }] }] : []),
        { name: 'path', label: 'Or the other library\'s data folder', placeholder: '~/formrec-work', hint: 'Recordings move with their tags; folders and spaces stay here.' },
      ]
      const v = await dialog.ask({ title: `Move ${titleOf(ids)} to another library`, ok: 'Move', fields })
      const dataDir = v?.['profile'] || v?.['path']?.trim()
      if (dataDir) await run(async () => { const r = await libraryApi.post<{ moved: string[] }>('transfer', { ids, dataDir }); return `Moved ${plural(r.moved.length, 'recording')} to the other library.` })
    },
    archive: (ids) => { optimistic(ids, (p) => { p.archivedAt = new Date().toISOString() }); return run(async () => { await libraryApi.post('archive', { ids, archived: true }); return `Archived ${titleOf(ids)}.` }) },
    unarchive: (ids) => { optimistic(ids, (p) => { p.archivedAt = undefined }); return run(async () => { await libraryApi.post('archive', { ids, archived: false }); return `Unarchived ${titleOf(ids)}.` }) },
    trash: (ids) => {
      optimistic(ids, (_p, e) => { e.trashed = true; ov.trash = [{ recording: e.rec, trashedAt: new Date().toISOString() }, ...ov.trash.filter((t) => t.recording.id !== e.rec.id)] })
      return run(async () => { await libraryApi.post('trash', { ids }); return `Moved ${titleOf(ids)} to the Trash. Restore it from the Trash.` })
    },
    restore: (ids) => {
      optimistic(ids, (_p, e) => { e.trashed = false; ov.trash = ov.trash.filter((t) => t.recording.id !== e.rec.id) })
      return run(async () => { await libraryApi.post('restore', { ids }); return `Restored ${titleOf(ids)}.` })
    },
    purge: async (ids) => {
      const v = await dialog.ask({ title: `Delete ${titleOf(ids)} for good?`, intro: 'This cannot be undone: the files are deleted from this computer.', ok: 'Delete for good', danger: true })
      if (v) await run(async () => { await libraryApi.post('purge', { ids }); return `Deleted ${titleOf(ids)}.` })
    },
  }

  const targets = (): string[] => {
    if (selected.size > 0) return shown.filter((id) => selected.has(id))
    const id = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-recording]')?.dataset['recording']
    return id ? [id] : []
  }

  // New things and scope actions. ------------------------------------------------------------------------------------
  const newThing = async (kind: string): Promise<void> => {
    if (kind === 'folder') {
      const inside = ov.org.folders.find((f) => f.id === scope.folderId)
      const v = await dialog.ask({ title: inside ? `New folder in ${inside.name}` : 'New folder', fields: [{ name: 'name', label: 'Name' }], ok: 'Create' })
      if (v?.['name']?.trim()) await run(async () => {
        const f = await libraryApi.post<{ id: string }>('folders', { name: v['name']!.trim(), parentId: inside?.id, spaceId: inside ? undefined : scope.spaceId && scope.spaceId !== ALL_SPACE ? scope.spaceId : undefined })
        scope = { tab: 'videos', folderId: f.id }
        return 'Folder created.'
      })
    } else if (kind === 'space') {
      const v = await dialog.ask({
        title: 'New space', ok: 'Create',
        intro: 'A space gathers recordings for a team. On this computer it is a shared shelf; synced, a copy of each recording goes to a folder your team already syncs (Dropbox, iCloud Drive, OneDrive, Syncthing or a network share) and theirs come back.',
        fields: [
          { name: 'name', label: 'Name' },
          { name: 'visibility', label: 'Who can find it', type: 'select', options: [{ value: 'open', label: 'Open: anyone using FormREC here' }, { value: 'closed', label: 'Closed: members only' }] },
          { name: 'kind', label: 'Where it lives', type: 'select', options: [{ value: 'local', label: 'On this computer' }, { value: 'synced', label: 'Synced through a folder' }] },
          { name: 'syncPath', label: 'Team folder (for a synced space)', placeholder: '~/Dropbox/Team recordings' },
        ],
      })
      if (v?.['name']?.trim()) await run(async () => {
        const s = await libraryApi.post<{ id: string }>('spaces', { name: v['name']!.trim(), visibility: v['visibility'], kind: v['kind'], syncPath: v['kind'] === 'synced' ? v['syncPath'] : undefined })
        scope = { tab: 'videos', spaceId: s.id }
        return 'Space created.'
      })
    } else if (kind === 'playlist') {
      const v = await dialog.ask({ title: 'New playlist', intro: 'Recordings in a playlist play one after another, in the order you set.', fields: [{ name: 'name', label: 'Name' }, { name: 'description', label: 'Description', type: 'textarea' }], ok: 'Create' })
      if (v?.['name']?.trim()) await run(async () => {
        const p = await libraryApi.post<{ id: string }>('playlists', { name: v['name']!.trim(), description: v['description'] ?? '', items: shown.filter((id) => selected.has(id)) })
        scope = { tab: 'videos', playlistId: p.id }
        return 'Playlist created.'
      })
    }
  }

  const scopeAction = async (id: string): Promise<void> => {
    const folder = ov.org.folders.find((f) => f.id === scope.folderId)
    const space = ov.org.spaces.find((s) => s.id === scope.spaceId)
    const playlist = ov.playlists.find((p) => p.id === scope.playlistId)
    const by = space?.admins.includes('me') ? 'me' : space?.admins[0] ?? 'me'
    if (id === 'subfolder') return newThing('folder')
    if (id === 'folder-rename' && folder) {
      const v = await dialog.ask({ title: 'Rename folder', fields: [{ name: 'name', label: 'Name', value: folder.name }], ok: 'Rename' })
      if (v?.['name']?.trim()) await run(async () => { await libraryApi.patch(`folders/${folder.id}`, { name: v['name'] }); return 'Folder renamed.' })
    } else if (id === 'folder-move' && folder) {
      const options = [{ value: '', label: folder.spaceId ? 'The top of the space' : 'The top of my library' },
        ...folderTree(ov.org, folder.spaceId).filter(({ folder: f }) => f.id !== folder.id).map(({ folder: f, depth }) => ({ value: f.id, label: `${em.repeat(depth)}${f.name}` }))]
      const v = await dialog.ask({ title: `Move ${folder.name}`, intro: 'A folder stays in its library or space; to move recordings elsewhere, select them and use Move.', fields: [{ name: 'parent', label: 'Inside', type: 'select', options }], ok: 'Move' })
      if (v) await run(async () => { await libraryApi.patch(`folders/${folder.id}`, { parentId: v['parent'] || null }); return 'Folder moved.' })
    } else if (id === 'folder-delete' && folder) {
      const v = await dialog.ask({ title: `Delete ${folder.name}?`, intro: 'The folder and its subfolders go; their recordings go back to the top of the library. No recording is deleted.', ok: 'Delete folder', danger: true })
      if (v) await run(async () => { await libraryApi.del(`folders/${folder.id}`); scope = { tab: 'videos' }; return 'Folder deleted.' })
    } else if (id === 'space-sync' && space) {
      await run(async () => { const r = await libraryApi.post<{ pushed: string[]; pulled: string[] }>(`spaces/${space.id}/sync`); return `Synced: ${plural(r.pushed.length, 'recording')} sent, ${plural(r.pulled.length, 'recording')} received.` })
    } else if (id === 'space-admin' && space) {
      const v = await dialog.ask({
        title: `${space.name} settings`, ok: 'Save', intro: 'Admins change a space. An open space can be closed; a closed space stays closed.',
        fields: [
          { name: 'name', label: 'Name', value: space.name },
          { name: 'visibility', label: 'Who can find it', type: 'select', value: space.visibility, options: space.visibility === 'closed' ? [{ value: 'closed', label: 'Closed: members only' }] : [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed: members only' }] },
          { name: 'members', label: 'Members, separated by commas', value: space.members.join(', ') },
          { name: 'admins', label: 'Admins', value: space.admins.join(', ') },
          { name: 'archived', label: 'Archived (no new recordings)', type: 'checkbox', value: String(space.archived) },
        ],
      })
      if (v) await run(async () => {
        await libraryApi.patch(`spaces/${space.id}`, { by, name: v['name'], visibility: v['visibility'], members: csv(v['members']), admins: csv(v['admins']), archived: v['archived'] === 'true' })
        return 'Space saved.'
      })
    } else if (id === 'space-delete' && space) {
      const v = await dialog.ask({ title: `Delete ${space.name}?`, intro: 'The space and its folders go; its recordings stay in your library.', ok: 'Delete space', danger: true })
      if (v) await run(async () => { await libraryApi.del(`spaces/${space.id}?by=${encodeURIComponent(by)}`); scope = { tab: 'videos' }; return 'Space deleted.' })
    } else if (id === 'playlist-play' && playlist) {
      location.hash = `#/playlist/${playlist.id}`
    } else if (id === 'playlist-edit' && playlist) {
      const v = await dialog.ask({
        title: `Edit ${playlist.name}`, ok: 'Save',
        fields: [
          { name: 'name', label: 'Name', value: playlist.name },
          { name: 'description', label: 'Description', type: 'textarea', value: playlist.description },
          { name: 'order', label: 'Order (one title per line, top plays first)', type: 'textarea', value: playlist.items.map((i) => entries.get(i)?.rec.title ?? i).join('\n') },
        ],
      })
      if (v) await run(async () => {
        const titles = (v['order'] ?? '').split('\n').map((t) => t.trim()).filter(Boolean)
        const items = titles.map((t) => playlist.items.find((i) => (entries.get(i)?.rec.title ?? i) === t)).filter((i): i is string => Boolean(i))
        await libraryApi.patch(`playlists/${playlist.id}`, { name: v['name'], description: v['description'], items: [...new Set(items)] })
        return 'Playlist saved.'
      })
    } else if (id === 'playlist-delete' && playlist) {
      const v = await dialog.ask({ title: `Delete ${playlist.name}?`, intro: 'Only the playlist goes; its recordings stay.', ok: 'Delete', danger: true })
      if (v) await run(async () => { await libraryApi.del(`playlists/${playlist.id}`); scope = { tab: 'videos' }; return 'Playlist deleted.' })
    } else if (id === 'tag-pin' && scope.tag) {
      const tag = scope.tag
      await run(async () => { await libraryApi.put('pins', { tag, pinned: !ov.org.pinnedTags.includes(tag) }); return 'Tags updated.' })
    } else if (id === 'history-clear') {
      await run(async () => { await libraryApi.del('history'); return 'History cleared.' })
    } else if (id === 'trash-empty') {
      const n = [...entries.values()].filter((e) => e.trashed).length
      if (n === 0) return say('The Trash is already empty.')
      const v = await dialog.ask({ title: 'Empty the Trash?', intro: `${plural(n, 'recording')} will be deleted from this computer for good.`, ok: 'Empty Trash', danger: true })
      if (v) await run(async () => { await libraryApi.post('purge', {}); return 'The Trash is empty.' })
    }
  }

  // Uploads (R4-54) and imports (R4-55), export (R4-57). --------------------------------------------------------------
  const queue: { file: File; row: HTMLElement }[] = []
  let running = 0
  const pump = (): void => {
    while (running < 2 && queue.length > 0) {
      const job = queue.shift()!
      running++
      const bar = job.row.querySelector<HTMLElement>('[data-library-upload-bar]')
      const note = job.row.querySelector('[data-library-upload-note]')
      uploadVideo(job.file, (f) => { bar?.style.setProperty('--lib-progress', f.toFixed(3)); setText(note, f < 1 ? `${Math.round(f * 100)}%` : 'Converting') })
        .then((rec) => { job.row.dataset['state'] = 'done'; bar?.style.setProperty('--lib-progress', '1'); setText(note, 'Added'); return reload().then(() => say(`Added "${rec.title}".`)) })
        .catch((error: unknown) => { job.row.dataset['state'] = 'failed'; setText(note, (error as Error).message) })
        .finally(() => { running--; pump() })
    }
  }
  const addFiles = (files: FileList | File[]): void => {
    const all = Array.from(files)
    if (all.length === 0) return
    uploads.hidden = false
    for (const file of all) {
      const row = h('li', { class: 'lib-upload', 'data-library-upload-row': '', 'data-state': 'waiting' },
        h('span', { class: 'lib-upload-name' }, file.name), h('span', { class: 'lib-upload-note', 'data-library-upload-note': '' }, 'Waiting'),
        h('span', { class: 'lib-upload-bar', 'data-library-upload-bar': '' }))
      uploadList.append(row)
      if (!IMPORT_EXT.test(file.name)) {
        row.dataset['state'] = 'failed'
        setText(row.querySelector('[data-library-upload-note]'), 'Not a video FormREC imports (MP4, MOV, WebM, M4V, WMV, AVI)')
        continue
      }
      queue.push({ file, row })
    }
    pump()
  }
  const importFolder = async (): Promise<void> => {
    const v = await dialog.ask({
      title: 'Import a folder', ok: 'Import',
      intro: 'Every video in the folder and its subfolders becomes a recording; files imported before are skipped. A Zoom recordings folder works well.',
      fields: [
        { name: 'path', label: 'Folder', placeholder: '~/Documents/Zoom' },
        { name: 'watch', label: 'Keep watching it (checked when FormREC starts and every hour)', type: 'checkbox' },
      ],
    })
    const path = v?.['path']?.trim()
    if (!path) return
    say('Importing...')
    await run(async () => {
      const r = await libraryApi.post<{ imported: unknown[]; skipped: { reason: string }[] }>('import-folder', { path })
      if (v?.['watch'] === 'true' && !ov.settings.watchFolders.includes(path)) await libraryApi.put('settings', { ...ov.settings, watchFolders: [...ov.settings.watchFolders, path] })
      const failed = r.skipped.filter((s) => s.reason !== 'imported before')
      return `Imported ${plural(r.imported.length, 'video')}${failed.length ? `; ${failed.length} could not be read (${failed[0]?.reason ?? ''})` : ''}.`
    })
  }
  const exportAll = async (): Promise<void> => {
    const picked = shown.filter((id) => selected.has(id))
    const v = await dialog.ask({
      title: 'Export', ok: 'Export',
      intro: 'Every file of each recording, with a manifest of its tags, folders and spaces.',
      fields: [
        { name: 'what', label: 'What', type: 'select', options: [...(picked.length ? [{ value: 'selected', label: `The ${plural(picked.length, 'selected recording')}` }] : []), { value: 'all', label: 'Everything in the library' }] },
        { name: 'as', label: 'As', type: 'select', options: [{ value: 'zip', label: 'A zip download' }, { value: 'folder', label: 'A folder on this computer' }] },
        { name: 'dest', label: 'Folder (for a folder export)', placeholder: '~/Desktop' },
      ],
    })
    if (!v) return
    const ids = v['what'] === 'selected' ? picked : []
    if (v['as'] === 'zip') {
      h('a', { href: libraryApi.exportZip(ids), download: '' }).click()
      say('Downloading the zip.')
    } else if (v['dest']?.trim()) {
      await run(async () => { const r = await libraryApi.post<{ folder: string; count: number }>('export', { dest: v['dest']!.trim(), ids: ids.length ? ids : undefined }); return `Exported ${plural(r.count, 'recording')} to ${r.folder}.` })
    }
  }

  // Events. ---------------------------------------------------------------------------------------------------------
  const setScope = (next: Scope): void => {
    scope = next
    selected.clear()
    say('')
    if (hits && next.tab === 'trash') void runSearch()
    apply()
  }
  rail.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const add = t.closest<HTMLElement>('[data-library-new]')
    if (add) return void newThing(add.dataset['libraryNew']!)
    const b = t.closest<HTMLElement>('[data-library-scope]')
    if (b) setScope(scopeOf(b.dataset['libraryScope']!))
  })
  const dragIds = 'application/x-formrec-ids'
  rail.addEventListener('dragover', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-library-scope]')
    if (b && e.dataTransfer?.types.includes(dragIds) && !/^(videos|history)$/.test(b.dataset['libraryScope']!)) { e.preventDefault(); b.toggleAttribute('data-drop-target', true) }
  })
  rail.addEventListener('dragleave', (e) => (e.target as HTMLElement).closest<HTMLElement>('[data-library-scope]')?.removeAttribute('data-drop-target'))
  rail.addEventListener('drop', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-library-scope]')
    const raw = e.dataTransfer?.getData(dragIds)
    if (!b || !raw) return
    e.preventDefault()
    e.stopPropagation()
    b.removeAttribute('data-drop-target')
    const ids = (JSON.parse(raw) as unknown[]).filter((x): x is string => typeof x === 'string' && entries.has(x))
    const [kind, value] = b.dataset['libraryScope']!.split(':')
    if (kind === 'folder') void run(async () => { await libraryApi.post('place', { ids, folderId: value, mode: 'move' }); return `Moved ${titleOf(ids)}.` })
    else if (kind === 'space') void run(async () => { await libraryApi.post('place', { ids, spaceId: value, mode: 'add' }); return `Added ${titleOf(ids)} to the space.` })
    else if (kind === 'playlist') void run(async () => { await libraryApi.patch(`playlists/${value}`, { add: ids }); return `Added ${titleOf(ids)} to the playlist.` })
    else if (kind === 'tag') void run(async () => { await libraryApi.post('tags', { ids, add: [value] }); return 'Tagged.' })
    else if (kind === 'archive') void acts['archive']!(ids)
    else if (kind === 'trash') void acts['trash']!(ids)
  })

  grid.addEventListener('dragstart', (e) => {
    const c = (e.target as HTMLElement).closest<HTMLElement>('[data-recording]')
    if (!c || !e.dataTransfer) return
    const id = c.dataset['recording']!
    const ids = selected.has(id) ? shown.filter((x) => selected.has(x)) : [id]
    e.dataTransfer.setData(dragIds, JSON.stringify(ids))
    e.dataTransfer.effectAllowed = 'move'
  })
  grid.addEventListener('toggle', (e) => {
    const d = e.target as HTMLDetailsElement
    if (d.open) for (const other of grid.querySelectorAll<HTMLDetailsElement>('details[open]')) if (other !== d) other.open = false
  }, true)
  grid.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const c = t.closest<HTMLElement>('[data-recording]')
    if (!c) return
    const id = c.dataset['recording']!
    const at = moments.get(id)
    if (at !== undefined && t.closest('[data-library-open]')) askSeek(id, at)
    const box = t.closest<HTMLInputElement>('[data-library-select]')
    if (box) {
      const range = e instanceof MouseEvent && e.shiftKey && anchor ? rangeBetween(shown, anchor, id) : [id]
      for (const r of range) box.checked ? selected.add(r) : selected.delete(r)
      anchor = id
      return apply()
    }
    const act = t.closest<HTMLElement>('[data-library-action]')
    if (act) {
      t.closest('details')?.removeAttribute('open')
      return void acts[act.dataset['libraryAction']!]?.([id])
    }
    const reg = t.closest<HTMLElement>('[data-recording-action]')
    if (reg) {
      t.closest('details')?.removeAttribute('open')
      const a = extra.find((x) => x.id === reg.dataset['recordingAction'])
      const rec = entries.get(id)?.rec
      if (a && rec) void Promise.resolve(a.run(rec)).catch(fail)
      return
    }
    if (t.closest('[data-library-open]')) {
      const me = e as MouseEvent
      if (c.dataset['state'] === 'trash' || selected.size > 0 || me.shiftKey) {
        e.preventDefault()
        if (c.dataset['state'] === 'trash' && selected.size === 0 && !me.shiftKey) return say('Restore it to watch it.')
        const range = me.shiftKey && anchor ? rangeBetween(shown, anchor, id) : [id]
        const on = !selected.has(id)
        for (const r of range) on ? selected.add(r) : selected.delete(r)
        anchor = id
        apply()
      }
    }
  })
  bulk.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-library-bulk]')
    if (!b) return
    const what = b.dataset['libraryBulk']!
    if (what === 'clear') { selected.clear(); return apply() }
    void acts[what]?.(shown.filter((id) => selected.has(id)))
  })
  where.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-library-scope-action]')
    if (b) void scopeAction(b.dataset['libraryScopeAction']!)
  })

  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let searchGen = 0
  const runSearch = async (): Promise<void> => {
    const q = search.value.trim()
    const mine = ++searchGen
    moments.clear()
    if (!q) { hits = null; snippets.clear(); return apply() }
    // What the client already knows matches at once (titles, chapters, summaries, tags); the server's answer, which
    // also reads transcripts and comments, then only adds to it.
    const words = q.toLowerCase().split(/\s+/).map((w) => w.replace(/^#+/, '')).filter(Boolean)
    const local = new Map<string, number>()
    for (const e of entries.values()) {
      const text = `${e.rec.title}\n${e.rec.summary}\n${e.rec.chapters.map((c) => `${c.title} ${c.say}`).join('\n')}\n${(ov.org.placements[e.rec.id]?.tags ?? []).join(' ')}`.toLowerCase()
      if (words.every((w) => text.includes(w))) local.set(e.rec.id, 1)
    }
    hits = local
    apply()
    try {
      const [own, transcripts] = await Promise.all([libraryApi.search(q, scope.tab === 'trash'), libraryApi.transcripts(q)])
      if (mine !== searchGen) return
      const merged = new Map<string, number>()
      snippets.clear()
      for (const hit of own.hits) { merged.set(hit.id, hit.score); if (hit.snippet) snippets.set(hit.id, hit.snippet) }
      for (const [id, s] of transcripts) if (entries.has(id)) merged.set(id, (merged.get(id) ?? 0) + s)
      if (insideBox.checked) {
        // The best moment of each recording ranks it first and is what its card shows and opens at.
        const inside = await ai.semantic(q, {}, 40).catch(() => undefined)
        if (mine !== searchGen) return
        for (const m of inside?.hits ?? []) {
          if (!entries.has(m.recordingId) || moments.has(m.recordingId)) continue
          moments.set(m.recordingId, m.atMs)
          merged.set(m.recordingId, 100 + m.score)
          snippets.set(m.recordingId, `${m.time}  ${m.speaker ? `${m.speaker}: ` : ''}${m.text}`)
        }
      }
      hits = merged
      apply()
    } catch (error) {
      fail(error)
    }
  }
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => void runSearch(), 120) })
  insideBox.addEventListener('change', () => { if (search.value.trim()) void runSearch() })
  sourceFilter.addEventListener('change', () => { filters.source = sourceFilter.value as Filters['source']; apply() })
  kindFilter.addEventListener('change', () => { filters.kind = kindFilter.value as Filters['kind']; apply() })
  importedBox.addEventListener('change', () => { filters.imported = importedBox.checked; apply() })
  zoomBox.addEventListener('change', () => {
    filters.zoom = zoomBox.checked ? zoomSet : undefined
    apply()
    if (zoomBox.checked) void libraryApi.zoomIds().then((ids) => { refreshZoom(ids); if (zoomBox.checked) apply() })
  })
  for (const b of sortButtons) b.addEventListener('click', () => {
    const next = b.dataset['sort'] as SortKey
    if (next === sort) return
    sort = next
    try { localStorage.setItem(SORT_KEY, sort) } catch { /* per-viewer convenience only */ }
    for (const x of sortButtons) x.setAttribute('aria-pressed', String(x.dataset['sort'] === sort))
    apply()
  })

  const view = h('section', { class: 'rv rv-library lib', 'data-view': 'library' },
    head,
    h('div', { class: 'lib-layout' }, rail, h('div', { class: 'lib-main' }, toolbar, where, grid, empty)),
    bulk, uploads, drop, fileInput, dialog.el)

  view.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-library-upload]')) fileInput.click()
    else if (t.closest('[data-library-import-folder]')) void importFolder()
    else if (t.closest('[data-library-export]')) void exportAll()
    else if (t.closest('[data-library-keys]')) dialog.info('Keyboard shortcuts', SHORTCUTS)
    else if (t.closest('[data-library-uploads-close]')) { uploads.hidden = true; for (const r of uploadList.querySelectorAll<HTMLElement>('[data-state="done"],[data-state="failed"]')) r.remove() }
  })
  fileInput.addEventListener('change', () => { if (fileInput.files) addFiles(fileInput.files); fileInput.value = '' })
  let dragDepth = 0
  const hasFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') ?? false
  view.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; drop.hidden = false } })
  view.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; drop.hidden = true } })
  view.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault() })
  // Videos dropped here are the library's (the one importer); a drop with only .frec packages is left to the documents
  // feature's window handler, which opens packages. preventDefault tells that handler the drop was taken.
  view.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return
    dragDepth = 0
    drop.hidden = true
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length > 0 && files.every((f) => /\.frec$/i.test(f.name))) return
    e.preventDefault()
    addFiles(files)
  })

  // Keyboard shortcuts while the library is shown (R4-21). -------------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (!view.isConnected || dialog.el.open) return
    const t = e.target as HTMLElement | null
    const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
    if (e.key === 'Escape') {
      if (t === search && search.value) { search.value = ''; void runSearch(); return }
      if (selected.size > 0) { selected.clear(); apply() }
      if (typing) t?.blur()
      return
    }
    if (typing && t?.getAttribute('type') !== 'checkbox') return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); for (const id of shown) selected.add(id); return apply() }
    if (mod || e.altKey) return
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-recording]')
    const moveFocus = (step: number): void => {
      const at = focused ? shown.indexOf(focused.dataset['recording']!) : -1
      const next = shown[Math.max(0, Math.min(shown.length - 1, at + step))]
      if (next) cards.get(next)?.querySelector<HTMLElement>('[data-library-open]')?.focus()
    }
    const key = e.key
    const keyed: Record<string, () => void> = {
      '/': () => search.focus(),
      '?': () => dialog.info('Keyboard shortcuts', SHORTCUTS),
      ArrowRight: () => moveFocus(1), ArrowDown: () => moveFocus(1), j: () => moveFocus(1),
      ArrowLeft: () => moveFocus(-1), ArrowUp: () => moveFocus(-1), k: () => moveFocus(-1),
      x: () => { const id = focused?.dataset['recording']; if (id) { selected.has(id) ? selected.delete(id) : selected.add(id); anchor = id; apply() } },
      u: () => fileInput.click(),
      m: () => { const ids = targets(); if (ids.length) void acts['move']!(ids) },
      t: () => { const ids = targets(); if (ids.length) void acts['tag']!(ids) },
      p: () => { const ids = targets(); if (ids.length) void acts['playlist']!(ids) },
      r: () => { const ids = targets(); if (ids.length === 1) void acts['rename']!(ids) },
      e: () => { const ids = targets(); if (ids.length) void acts[scope.tab === 'archive' ? 'unarchive' : 'archive']!(ids) },
      Delete: () => { const ids = targets(); if (ids.length && scope.tab !== 'trash') void acts['trash']!(ids) },
      '#': () => { const ids = targets(); if (ids.length && scope.tab !== 'trash') void acts['trash']!(ids) },
    }
    keyed['Backspace'] = keyed['Delete']!
    const fn = keyed[key]
    if (fn) { e.preventDefault(); fn() }
  }, { signal })

  apply()
  return view
}
