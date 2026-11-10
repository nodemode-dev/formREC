/**
 * The team library's client: the Team view (#/library/team: the team spaces this computer follows and the recordings in
 * them, pulled from the relay with this computer's key), the team player (#/team/<id>: the relay's share page in a frame,
 * with Save a copy), the conflicts waiting from folder-synced spaces (keep this version or the other), and the Settings
 * section. Everything is built once with fixed-size slots and filled in place afterwards (zero layout shift); elements
 * are found by data attributes.
 */
import { api } from './api.js'
import { h, safeHref } from './dom.js'
import { button, icon, length, panel, when } from './view-kit.js'

export interface TeamSpaceRow { id: string; name: string; visibility: 'open' | 'closed'; members: number; followed: boolean }
export interface TeamItemRow {
  id: string; shareId: string; title: string; summary: string; durationMs: number; owner: string | null; updatedAt: string
  spaces: string[]; poster: string | null; mine: boolean; link: string; embed: string; savedAs?: string
}
export interface TeamViewData { connected: boolean; url?: string; lastIndex?: string; lastError?: { at: string; message: string }; spaces: TeamSpaceRow[]; items: TeamItemRow[] }
export interface ConflictRow { id: string; of: string; ofTitle: string; title: string; spaceId: string; device: string; deviceName: string; at: string }
export interface TeamStatusData {
  connected: boolean; url?: string; device: { id: string; name: string }
  followed: { id: string; name: string; kind: 'relay' | 'folder'; followed: boolean; visibility: 'open' | 'closed'; syncPath?: string; syncedAt?: string }[]
  lastIndex?: string; lastError?: { at: string; message: string }; pendingTransfers: string[]; conflicts: ConflictRow[]
}

export const teamApi = {
  team: (refresh = false) => api.json<TeamViewData>(`/api/teamsync/team${refresh ? '?refresh=1' : ''}`, 'GET'),
  status: () => api.json<TeamStatusData>('/api/teamsync', 'GET'),
  posters: (ids: string[]) => api.json<{ posters: Record<string, string> }>(`/api/teamsync/posters?ids=${ids.map(encodeURIComponent).join(',')}`, 'GET'),
  copy: (id: string) => api.json<{ id: string; title: string }>(`/api/teamsync/team/${encodeURIComponent(id)}/copy`, 'POST', {}),
  follow: (spaceId: string, followed: boolean) => api.json<TeamStatusData>('/api/teamsync/follow', 'PUT', { spaceId, followed }),
  sync: () => api.json<{ folders: Record<string, { pushed?: string[]; pulled?: string[]; conflicts?: string[]; error?: string }>; team: boolean; error?: string; status: TeamStatusData }>('/api/teamsync/sync', 'POST', {}),
  resolve: (id: string, keep: 'mine' | 'theirs') => api.json<{ kept: string }>(`/api/teamsync/conflicts/${encodeURIComponent(id)}/resolve`, 'POST', { keep }),
}

const set = (el: Element | null | undefined, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text
}

// Conflicts ----------------------------------------------------------------------------------------------------------

/** The conflicted copies waiting, each with the two choices. The list is rebuilt only when its rows change. */
export function conflictsPanel(onChange: () => void): { el: HTMLElement; fill(rows: ConflictRow[]): void } {
  const list = h('ul', { class: 'tm-conflicts', 'data-team-conflicts': '' })
  const note = h('p', { class: 'rv-hint tm-conflict-note', 'data-team-conflict-note': '', role: 'status' }, '')
  const el = panel('Conflicts waiting', 'refresh', [
    h('p', { class: 'rv-hint' }, 'Two computers changed the same recording at once. Both versions are kept. Pick the one to keep; the other goes to the Trash and your choice reaches the other computers.'),
    list, note,
  ], { 'data-team-conflict-panel': '' })
  el.hidden = true
  let shown = ''
  const act = async (id: string, keep: 'mine' | 'theirs'): Promise<void> => {
    try { await teamApi.resolve(id, keep); set(note, 'Done.'); onChange() } catch (e) { set(note, (e as Error).message) }
  }
  return {
    el,
    fill(rows) {
      el.hidden = rows.length === 0
      const key = rows.map((r) => r.id).join(',')
      if (key === shown) return
      shown = key
      list.replaceChildren(...rows.map((r) => {
        const mine = button('Keep mine', 'check', { class: 'rv-btn', 'data-team-keep': 'mine' })
        const theirs = button('Keep theirs', 'check', { class: 'rv-btn', 'data-team-keep': 'theirs' })
        mine.addEventListener('click', () => void act(r.id, 'mine'))
        theirs.addEventListener('click', () => void act(r.id, 'theirs'))
        return h('li', { class: 'tm-conflict', 'data-team-conflict': r.id },
          h('div', { class: 'tm-conflict-main' }, h('strong', {}, r.ofTitle), h('span', {}, `The other version is from ${r.deviceName}, ${when(r.at)}. It is kept as "${r.title}".`)),
          h('a', { class: 'rv-btn', href: `#/f/${r.id}`, 'data-team-conflict-open': '' }, icon('play', 14), h('span', { class: 'rv-label' }, 'Look at theirs')), mine, theirs)
      }))
    },
  }
}

// The Team view ------------------------------------------------------------------------------------------------------

function card(item: TeamItemRow, onCopy: (item: TeamItemRow, btn: HTMLButtonElement) => void): HTMLElement {
  const copy = button(item.savedAs ? 'Saved' : 'Save a copy', 'download', { class: 'rv-btn', 'data-team-copy': item.id })
  copy.addEventListener('click', () => onCopy(item, copy))
  const open = h('a', { class: 'rv-btn rv-cta', href: `#/team/${item.id}`, 'data-team-play': item.id }, icon('play', 14), h('span', { class: 'rv-label' }, 'Play'))
  return h('li', { class: 'tm-card', 'data-team-item': item.id },
    h('a', { class: 'tm-poster', href: `#/team/${item.id}`, tabindex: '-1', 'aria-hidden': 'true' }, h('img', { alt: '', 'data-team-poster': item.id, width: '320', height: '180' })),
    h('strong', { class: 'tm-title', 'data-team-title': '' }, item.title),
    h('span', { class: 'tm-meta', 'data-team-meta': '' }, ''),
    h('div', { class: 'tm-actions' }, open, copy))
}

function fillCard(li: HTMLElement, item: TeamItemRow, spaces: TeamSpaceRow[]): void {
  set(li.querySelector('[data-team-title]'), item.title)
  const names = item.spaces.map((s) => spaces.find((x) => x.id === s)?.name ?? s).join(', ')
  set(li.querySelector('[data-team-meta]'), `${item.owner === 'owner' || item.owner === null ? 'Owner' : item.owner}  ${length(item.durationMs)}  ${when(item.updatedAt)}  ${names}`)
  const copy = li.querySelector<HTMLButtonElement>('[data-team-copy]')
  if (copy) set(copy.querySelector('.rv-label'), item.savedAs ? 'Saved' : 'Save a copy')
}

export async function teamView(): Promise<HTMLElement> {
  const status = h('p', { class: 'rv-sub', 'data-team-status': '' }, 'Loading')
  const grid = h('ul', { class: 'tm-grid', 'data-team-grid': '' })
  const empty = h('p', { class: 'tm-empty rv-hint', 'data-team-empty': '' }, '')
  const chips = h('div', { class: 'tm-chips', 'data-team-spaces': '' })
  const note = h('p', { class: 'rv-hint tm-note', 'data-team-note': '', role: 'status' }, '')
  const refresh = button('Refresh', 'refresh', { class: 'rv-btn', 'data-team-refresh': '' })
  const conflicts = conflictsPanel(() => void load(false))
  let data: TeamViewData = { connected: false, spaces: [], items: [] }

  const onCopy = (item: TeamItemRow, btn: HTMLButtonElement): void => {
    btn.disabled = true
    set(note, `Saving a copy of ${item.title}`)
    void teamApi.copy(item.id).then((saved) => {
      set(note, `Saved. It is in your library as ${saved.title}.`)
      item.savedAs = saved.id
      const li = grid.querySelector<HTMLElement>(`[data-team-item="${item.id}"]`)
      if (li) fillCard(li, item, data.spaces)
    }).catch((e: Error) => set(note, e.message)).finally(() => { btn.disabled = false })
  }

  const fill = (): void => {
    set(status, !data.connected ? 'Not connected to a relay. Connect one in Settings, Relay.' : `${data.url ?? ''}${data.lastIndex ? `, updated ${when(data.lastIndex)}` : ''}${data.lastError ? `, last try failed: ${data.lastError.message}` : ''}`)
    const have = new Map([...grid.children].map((c) => [(c as HTMLElement).dataset['teamItem'] ?? '', c as HTMLElement]))
    const next = data.items.map((item) => {
      const li = have.get(item.id) ?? card(item, onCopy)
      fillCard(li, item, data.spaces)
      return li
    })
    if (next.length !== have.size || next.some((li, i) => grid.children[i] !== li)) grid.replaceChildren(...next)
    set(empty, data.connected && data.items.length === 0 ? 'Nothing in the team spaces you follow yet. A creator publishes a recording into a space and it shows up here.' : '')
    const existing = new Map([...chips.children].map((c) => [(c as HTMLElement).dataset['teamSpace'] ?? '', c as HTMLElement]))
    const chipList = data.spaces.map((s) => {
      let label = existing.get(s.id)
      if (!label) {
        const box = h('input', { type: 'checkbox', 'data-team-follow': s.id, 'aria-label': `Follow ${s.name}` }) as HTMLInputElement
        box.addEventListener('change', () => void teamApi.follow(s.id, box.checked).then(() => load(false)))
        label = h('label', { class: 'tm-chip', 'data-team-space': s.id }, box, h('span', {}, ''))
      }
      const input = label.querySelector<HTMLInputElement>('input')!
      if (input.checked !== s.followed) input.checked = s.followed
      set(label.querySelector('span'), `${s.name}  ${s.visibility}  ${s.members} members`)
      return label
    })
    if (chipList.length !== existing.size || chipList.some((c, i) => chips.children[i] !== c)) chips.replaceChildren(...chipList)
    const missing = data.items.filter((i) => i.poster).map((i) => i.id).filter((id) => !grid.querySelector<HTMLImageElement>(`[data-team-poster="${id}"]`)?.getAttribute('src'))
    if (missing.length > 0) void teamApi.posters(missing).then(({ posters }) => {
      for (const [id, url] of Object.entries(posters)) grid.querySelector(`[data-team-poster="${id}"]`)?.setAttribute('src', url)
    }).catch(() => undefined)
  }

  async function load(pull: boolean): Promise<void> {
    try {
      data = await teamApi.team(pull)
      conflicts.fill((await teamApi.status()).conflicts)
    } catch (e) {
      set(note, (e as Error).message)
    }
    fill()
  }
  refresh.addEventListener('click', () => {
    refresh.disabled = true
    void teamApi.sync().then((r) => { set(note, r.error ?? 'Synced.') }).catch((e: Error) => set(note, e.message)).then(() => load(false)).finally(() => { refresh.disabled = false })
  })

  const view = h('section', { class: 'rv tm-view', 'data-view': 'team' },
    h('header', { class: 'rv-viewhead' }, h('div', {}, h('h1', {}, 'Team'), status), h('div', { class: 'rv-actions' }, refresh)),
    chips, h('div', { class: 'tm-gridbox' }, grid, empty), note, conflicts.el)
  await load(false)
  void load(true)
  return view
}

// The team player ------------------------------------------------------------------------------------------------------

export async function teamPlayer(id: string): Promise<HTMLElement> {
  const data = await teamApi.team(false)
  const item = data.items.find((i) => i.id === id)
  const note = h('p', { class: 'rv-hint tm-note', 'data-team-note': '', role: 'status' }, '')
  if (!item) return h('section', { class: 'rv tm-view', 'data-view': 'team-player' }, h('p', { class: 'rv-hint' }, 'That recording is not in a team space you follow.'), h('a', { class: 'rv-btn', href: '#/library/team' }, 'Back to Team'))
  const embed = safeHref(item.embed)
  const frame = h('iframe', { class: 'tm-frame', 'data-team-frame': '', title: item.title, allow: 'fullscreen; autoplay', sandbox: 'allow-scripts allow-same-origin allow-popups allow-forms', referrerpolicy: 'no-referrer' })
  if (embed) frame.setAttribute('src', embed)
  const copy = button(item.savedAs ? 'Saved' : 'Save a copy', 'download', { class: 'rv-btn', 'data-team-copy': item.id })
  copy.addEventListener('click', () => {
    copy.disabled = true
    void teamApi.copy(item.id).then((saved) => { set(copy.querySelector('.rv-label'), 'Saved'); set(note, `Saved. It is in your library as ${saved.title}.`) }).catch((e: Error) => set(note, e.message)).finally(() => { copy.disabled = false })
  })
  const link = safeHref(item.link)
  return h('section', { class: 'rv tm-view tm-player', 'data-view': 'team-player' },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, item.title), h('p', { class: 'rv-sub' }, `${item.owner === 'owner' || item.owner === null ? 'Owner' : item.owner}  ${length(item.durationMs)}  ${when(item.updatedAt)}`)),
      h('div', { class: 'rv-actions' },
        h('a', { class: 'rv-btn', href: '#/library/team', 'data-team-back': '' }, h('span', { class: 'rv-label' }, 'Team')),
        link ? h('a', { class: 'rv-btn', href: link, target: '_blank', rel: 'noopener noreferrer', 'data-team-open': '' }, icon('external', 14), h('span', { class: 'rv-label' }, 'Open on the relay')) : null,
        copy)),
    h('div', { class: 'tm-framebox' }, frame), note)
}

// Settings ---------------------------------------------------------------------------------------------------------------

export function teamSettings(): HTMLElement {
  const list = h('ul', { class: 'tm-follow-list', 'data-team-follow-list': '' })
  const device = h('span', { class: 'settings-value mono', 'data-team-device': '' }, '')
  const last = h('span', { class: 'settings-value mono', 'data-team-last': '' }, 'Never')
  const note = h('p', { class: 'settings-note tm-note', 'data-team-note': '', role: 'status' }, '')
  const sync = button('Sync now', 'refresh', { class: 'btn', 'data-team-sync': '' })
  const row = (label: string, hint: string, control: HTMLElement): HTMLElement => h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
  const conflicts = conflictsPanel(() => void load())
  const page = h('div', { class: 'tm-settings', 'data-team-settings': '' },
    h('p', { class: 'settings-note' }, 'Team spaces come from the relay (spaces you can see) or from a shared folder (Dropbox, iCloud, a network share). Choose which ones this computer follows.'),
    h('div', { class: 'settings-group' }, row('This computer', 'How other computers see it in a shared folder.', device), row('Last sync', 'The newest sync of any followed space.', last)),
    list, h('div', { class: 'tm-actions' }, sync), note, conflicts.el)
  async function load(): Promise<void> {
    try {
      const s = await teamApi.status()
      set(device, s.device.name)
      const times = [s.lastIndex, ...s.followed.map((f) => f.syncedAt)].filter((t): t is string => Boolean(t)).sort()
      set(last, times.length ? when(times[times.length - 1]!) : 'Never')
      const have = new Map([...list.children].map((c) => [(c as HTMLElement).dataset['teamFollowRow'] ?? '', c as HTMLElement]))
      const rows = s.followed.map((f) => {
        let li = have.get(f.id)
        if (!li) {
          const box = h('input', { type: 'checkbox', 'data-team-follow': f.id, 'aria-label': `Follow ${f.name}` }) as HTMLInputElement
          box.addEventListener('change', () => void teamApi.follow(f.id, box.checked).then(() => load()))
          li = h('li', { class: 'tm-follow', 'data-team-follow-row': f.id }, box, h('div', { class: 'tm-follow-main' }, h('strong', {}, ''), h('span', {}, '')))
        }
        const box = li.querySelector<HTMLInputElement>('input')!
        if (box.checked !== f.followed) box.checked = f.followed
        set(li.querySelector('strong'), f.name)
        set(li.querySelector('.tm-follow-main span'), `${f.kind === 'folder' ? `Folder ${f.syncPath ?? ''}` : 'Relay'}, ${f.visibility}, ${f.syncedAt ? `synced ${when(f.syncedAt)}` : 'not synced yet'}`)
        return li
      })
      if (rows.length !== have.size || rows.some((r, i) => list.children[i] !== r)) list.replaceChildren(...rows)
      set(note, s.pendingTransfers.length ? `Waiting to hand over the relay recordings of ${s.pendingTransfers.join(', ')}.` : s.lastError ? `Last relay try failed: ${s.lastError.message}` : '')
      conflicts.fill(s.conflicts)
    } catch (e) {
      set(note, (e as Error).message)
    }
  }
  sync.addEventListener('click', () => {
    sync.disabled = true
    void teamApi.sync().catch((e: Error) => set(note, e.message)).then(() => load()).finally(() => { sync.disabled = false })
  })
  void load()
  // The page is built when the app starts; reading it again whenever Settings opens keeps it current.
  document.addEventListener('click', (e) => { if ((e.target as Element | null)?.closest?.('[data-settings-open]')) void load() })
  return page
}
