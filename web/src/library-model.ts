/**
 * The library view's data and its pure logic: what /api/library answers, and which cards a tab, a folder, a space, a
 * playlist, a tag, the filters, the search and the sort leave visible, in which order. The view draws every card
 * once and applies this result in place (hidden and CSS order), so nothing is rebuilt and nothing moves.
 */
import { api, authHeaders, keyHeaders, token, type Recording } from './api.js'

export interface Folder { id: string; name: string; parentId?: string; spaceId?: string; createdAt: string }
export interface Space {
  id: string; name: string; visibility: 'open' | 'closed'; kind: 'local' | 'synced'; syncPath?: string
  members: string[]; admins: string[]; archived: boolean; createdAt: string
}
export interface Placement { folderId?: string; spaces: string[]; tags: string[]; archivedAt?: string; trashedAt?: string; importedFrom?: string }
export interface Org { folders: Folder[]; spaces: Space[]; placements: Record<string, Placement>; pinnedTags: string[] }
export interface Playlist { id: string; name: string; description: string; items: string[]; createdAt: string }
export interface History { entries: { id: string; at: string }[]; views: Record<string, number> }
export interface LibrarySettings { trashDays: number; watchFolders: string[] }
export interface Overview {
  org: Org; playlists: Playlist[]; history: History; settings: LibrarySettings
  trash: { recording: Recording; trashedAt: string }[]; tools: { ffmpeg: boolean; ffprobe: boolean }
  /** Recordings with the edit feature's poster (edit-thumb.png): id to its modification time. */
  posters?: Record<string, number>
  /** Agent recordings whose last freshness check found them out of date (src/wtdiff): id to stale or broken. */
  stale?: Record<string, 'stale' | 'broken'>
}

export const RECENT_MAX = 6

/**
 * Home's Recent (P-03): the documents feature's recent list (GET /api/documents/recent, what was opened last, the
 * same list as File > Open Recent) first, then the newest recordings until there are `max`; gone ones are skipped.
 */
export function recentOrder(opened: readonly { id: string; exists?: boolean }[], all: readonly Recording[], max = RECENT_MAX): Recording[] {
  const byId = new Map(all.map((r) => [r.id, r]))
  const out: Recording[] = []
  const seen = new Set<string>()
  const take = (r: Recording | undefined): void => { if (r && !seen.has(r.id) && out.length < max) { seen.add(r.id); out.push(r) } }
  for (const o of opened) if (o.exists !== false) take(byId.get(o.id))
  for (const r of [...all].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))) take(r)
  return out
}

/** A library this one can move recordings to, for the transfer picker. */
export interface TransferTarget { value: string; label: string }

/**
 * The other libraries, from what GET /api/workspace/profiles answers (the workspace feature's profilesView:
 * `{ profiles: [{ id, name, dir, current }] }`, or a bare array): each profile's folder (`dir`), without the one this
 * library is (`current`). Anything else is skipped.
 */
export function transferTargets(body: unknown): TransferTarget[] {
  const arr = Array.isArray(body) ? body : (body as { profiles?: unknown } | null)?.profiles
  if (!Array.isArray(arr)) return []
  return arr.flatMap((p) => {
    const o = (p ?? {}) as { dir?: unknown; name?: unknown; current?: unknown }
    if (typeof o.dir !== 'string' || !o.dir || o.current === true) return []
    return [{ value: o.dir, label: typeof o.name === 'string' && o.name ? o.name : o.dir }]
  })
}
export interface Hit { id: string; score: number; where: string[]; snippet?: string; inTrash?: boolean }

export const ALL_SPACE = 'all'
export const IMPORT_ACCEPT = '.mp4,.mov,.webm,.m4v,.wmv,.avi,video/mp4,video/quicktime,video/webm,video/x-m4v,video/x-ms-wmv,video/x-msvideo'
export const IMPORT_EXT = /\.(mp4|mov|webm|m4v|wmv|avi)$/i

export type Tab = 'videos' | 'history' | 'archive' | 'trash'
export type SortKey = 'newest' | 'oldest' | 'title' | 'length' | 'views'
export const SORTS: { id: SortKey; label: string }[] = [
  { id: 'newest', label: 'Newest first' }, { id: 'oldest', label: 'Oldest first' },
  { id: 'title', label: 'Title' }, { id: 'length', label: 'Length' }, { id: 'views', label: 'Most viewed' },
]

export interface Scope {
  tab: Tab
  folderId?: string
  spaceId?: string
  playlistId?: string
  tag?: string
}

/** `zoom`: when set, only these recording ids (the ones imported from Zoom cloud meetings, the zoom feature's list) pass. */
export interface Filters { source: '' | 'person' | 'agent'; kind: '' | 'walkthrough' | 'screen' | 'camera' | 'audio'; imported: boolean; zoom?: ReadonlySet<string> }

export interface Entry { rec: Recording; trashed: boolean }

/** Recordings by date, as a new list (kept for the earlier callers and tests). */
export function sortRecordings(list: readonly Recording[], order: 'newest' | 'oldest'): Recording[] {
  return sortEntries(list.map((rec) => ({ rec, trashed: false })), order, { entries: [], views: {} }).map((e) => e.rec)
}

export function sortEntries(list: readonly Entry[], key: SortKey, history: History): Entry[] {
  const at = (e: Entry): number => new Date(e.rec.createdAt).getTime() || 0
  const by: Record<SortKey, (a: Entry, b: Entry) => number> = {
    newest: (a, b) => at(b) - at(a),
    oldest: (a, b) => at(a) - at(b),
    title: (a, b) => a.rec.title.localeCompare(b.rec.title, undefined, { sensitivity: 'base', numeric: true }) || at(b) - at(a),
    length: (a, b) => b.rec.durationMs - a.rec.durationMs || at(b) - at(a),
    views: (a, b) => (history.views[b.rec.id] ?? 0) - (history.views[a.rec.id] ?? 0) || at(b) - at(a),
  }
  return [...list].sort(by[key])
}

/** A folder and every folder inside it, at any depth. */
export function folderAndBelow(org: Org, id: string): Set<string> {
  const out = new Set([id])
  for (let grew = true; grew;) {
    grew = false
    for (const f of org.folders) if (f.parentId && out.has(f.parentId) && !out.has(f.id)) { out.add(f.id); grew = true }
  }
  return out
}

/** Folders as a tree, depth first, each with its depth. */
export function folderTree(org: Org, spaceId?: string): { folder: Folder; depth: number }[] {
  const out: { folder: Folder; depth: number }[] = []
  const visit = (parent: string | undefined, depth: number): void => {
    for (const f of org.folders.filter((x) => x.parentId === parent && (parent !== undefined || x.spaceId === spaceId)).sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({ folder: f, depth })
      if (depth < 8) visit(f.id, depth + 1)
    }
  }
  visit(undefined, 0)
  return out
}

export function allTags(org: Org): string[] {
  const set = new Set(Object.values(org.placements).filter((p) => !p.trashedAt).flatMap((p) => p.tags))
  return [...set].sort((a, b) => {
    const pa = org.pinnedTags.includes(a) ? 0 : 1
    const pb = org.pinnedTags.includes(b) ? 0 : 1
    return pa - pb || a.localeCompare(b)
  })
}

function inScope(e: Entry, scope: Scope, org: Org, playlists: Playlist[], below: Set<string> | undefined): boolean {
  const p = org.placements[e.rec.id]
  if (scope.tab === 'trash') return e.trashed
  if (e.trashed) return false
  if (scope.tab === 'archive') return Boolean(p?.archivedAt)
  if (p?.archivedAt) return false
  if (scope.playlistId) return playlists.find((x) => x.id === scope.playlistId)?.items.includes(e.rec.id) ?? false
  if (scope.folderId) return p?.folderId !== undefined && (below?.has(p.folderId) ?? false)
  if (scope.spaceId) {
    const folderSpace = org.folders.find((f) => f.id === p?.folderId)?.spaceId
    return (p?.spaces ?? []).includes(scope.spaceId) || folderSpace === scope.spaceId
  }
  if (scope.tag) return (p?.tags ?? []).includes(scope.tag)
  return true
}

function passes(e: Entry, f: Filters, org: Org): boolean {
  if (f.source && e.rec.source !== f.source) return false
  if (f.kind && (e.rec.mode ?? 'walkthrough') !== f.kind) return false
  if (f.imported && !org.placements[e.rec.id]?.importedFrom) return false
  if (f.zoom && !f.zoom.has(e.rec.id)) return false
  return true
}

/**
 * The ids to show, in order. With a search (hits not null) only matches are shown, best first; a playlist keeps its
 * order and the history its own (newest view first); otherwise the chosen sort.
 */
export function visibleIds(entries: readonly Entry[], scope: Scope, filters: Filters, sort: SortKey, ov: Pick<Overview, 'org' | 'playlists' | 'history'>, hits: Map<string, number> | null): string[] {
  const below = scope.folderId ? folderAndBelow(ov.org, scope.folderId) : undefined
  let list = entries.filter((e) => inScope(e, scope, ov.org, ov.playlists, below) && passes(e, filters, ov.org))
  if (scope.tab === 'history') {
    const order = new Map(ov.history.entries.map((h, i) => [h.id, i]))
    list = list.filter((e) => order.has(e.rec.id)).sort((a, b) => order.get(a.rec.id)! - order.get(b.rec.id)!)
  } else if (scope.playlistId) {
    const items = ov.playlists.find((x) => x.id === scope.playlistId)?.items ?? []
    list.sort((a, b) => items.indexOf(a.rec.id) - items.indexOf(b.rec.id))
  } else {
    list = sortEntries(list, sort, ov.history)
  }
  if (hits) list = list.filter((e) => hits.has(e.rec.id)).sort((a, b) => (hits.get(b.rec.id) ?? 0) - (hits.get(a.rec.id) ?? 0))
  return list.map((e) => e.rec.id)
}

/** The ids between two cards in the shown order, both included (shift-click selects a range). */
export function rangeBetween(order: readonly string[], from: string, to: string): string[] {
  const a = order.indexOf(from)
  const b = order.indexOf(to)
  if (a < 0 || b < 0) return [to]
  return order.slice(Math.min(a, b), Math.max(a, b) + 1)
}

/**
 * Whatever /api/transcripts/search answers (the transcripts feature's shape is its own), as recording ids with a
 * score: an array, or { hits | results | matches: [...] }, of ids or of objects with recordingId or id.
 */
export function transcriptHits(body: unknown): Map<string, number> {
  const out = new Map<string, number>()
  const list = Array.isArray(body) ? body : body && typeof body === 'object'
    ? ((body as Record<string, unknown>)['hits'] ?? (body as Record<string, unknown>)['results'] ?? (body as Record<string, unknown>)['matches'] ?? []) : []
  if (!Array.isArray(list)) return out
  for (const item of list) {
    const id = typeof item === 'string' ? item : item && typeof item === 'object' ? ((item as Record<string, unknown>)['recordingId'] ?? (item as Record<string, unknown>)['id']) : undefined
    if (typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,80}$/.test(id)) out.set(id, (out.get(id) ?? 0) + 2)
  }
  return out
}

/** The library's own API (the token rides on every call). */
export const libraryApi = {
  overview: () => api.json<Overview>('/api/library', 'GET'),
  /** The recordings imported from Zoom cloud meetings (the zoom feature); none when it is not there. */
  zoomIds: (): Promise<Set<string>> => api.json<{ ids: string[] }>('/api/zoom/imported', 'GET').then((r) => new Set(r.ids), () => new Set<string>()),
  search: (q: string, trash: boolean) => api.json<{ hits: Hit[] }>(`/api/library/search?q=${encodeURIComponent(q)}${trash ? '&trash=1' : ''}`, 'GET'),
  /** The transcripts feature's search, when it is there; nothing when it is not. */
  async transcripts(q: string): Promise<Map<string, number>> {
    try {
      const res = await fetch(`/api/transcripts/search?q=${encodeURIComponent(q)}`, { headers: authHeaders() })
      return res.ok ? transcriptHits(await res.json()) : new Map()
    } catch {
      return new Map()
    }
  },
  post: <T>(path: string, body?: unknown) => api.json<T>(`/api/library/${path}`, 'POST', body ?? {}),
  patch: <T>(path: string, body: unknown) => api.json<T>(`/api/library/${path}`, 'PATCH', body),
  put: <T>(path: string, body: unknown) => api.json<T>(`/api/library/${path}`, 'PUT', body),
  del: <T>(path: string) => api.json<T>(`/api/library/${path}`, 'DELETE'),
  exportZip: (ids: string[]) => `/api/library/export.zip?ids=${encodeURIComponent(ids.join(','))}&token=${encodeURIComponent(token())}`,
  /**
   * Duplicate (R4-16) through the one Duplicate, the edit feature's POST /api/edit/:id/duplicate (it copies the edit
   * and leaves views and comments behind); the library then gives the copy the original's folder, spaces and tags.
   */
  async duplicate(id: string): Promise<Recording> {
    const res = await fetch(`/api/edit/${encodeURIComponent(id)}/duplicate`, { method: 'POST', headers: authHeaders() })
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string }
    if (!res.ok || !body.id) throw new Error(body.error ?? `duplicate failed (${res.status})`)
    await libraryApi.post(`placement/${encodeURIComponent(body.id)}`, { from: id }).catch(() => undefined)
    return api.get(body.id)
  },
}

/** Upload one file with progress (XMLHttpRequest reports upload progress; fetch does not). */
export function uploadVideo(file: File, onProgress: (fraction: number) => void): Promise<Recording> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/library/import?name=${encodeURIComponent(file.name)}`)
    xhr.setRequestHeader('Authorization', authHeaders()['Authorization']!)
    for (const [name, value] of Object.entries(keyHeaders('POST', '/api/library/import'))) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total) }
    xhr.onerror = () => reject(new Error('the upload stopped'))
    xhr.onload = () => {
      let body: { recording?: Recording; error?: string } = {}
      try { body = JSON.parse(xhr.responseText) as typeof body } catch { /* not JSON */ }
      if (xhr.status === 200 && body.recording) resolve(body.recording)
      else reject(new Error(body.error ?? `upload failed (${xhr.status})`))
    }
    xhr.send(file)
  })
}
