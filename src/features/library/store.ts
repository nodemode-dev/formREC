/**
 * The library's organisation store: one writer at a time (a promise chain), every write atomic through
 * readFeatureJson/writeFeatureJson in <data>/library/. Recording folders move to <data>/trash/<id> when trashed and
 * back when restored; the core list never sees the trash because it lives outside recordings/.
 */
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { logActivity } from '../workspace/activity.js'
import { playHistory, readPlays } from '../engage/store.js'
import { z } from 'zod'

/** When the History tab was last cleared (<data>/library/history-cleared.json). */
const ClearedSchema = z.object({ at: z.string() })
import type { Events } from '../types.js'
import type { Library } from '../../store/library.js'
import { RecordingSchema, type Recording } from '../../model/recording.js'
import { RenameError, renameRecording } from '../../mcp/tools.js'
import {
  ALL_SPACE, FEATURE_ID, HistorySchema, OrgSchema, PlaylistsSchema, REC_ID, SettingsSchema,
  defaultSettings, emptyOrg, emptyPlacement, normaliseTag, orgId,
  type Folder, type History, type LibrarySettings, type Org, type Placement, type Playlist, type Space,
} from './model.js'

export class LibraryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const DAY = 24 * 60 * 60 * 1000

export interface TrashEntry { recording: Recording; trashedAt: string }

/** Who did a change and why, for its line in the activity log (the retention sweep logs as 'system'). */
export interface ActivityNote { actor: string; action?: string; detail?: string }

/**
 * One chain of changes per data folder, shared by every LibraryStore in this process (the feature's, its MCP tools',
 * and the workspace retention sweep's through the functions at the end of this file), so none loses another's write.
 */
const chains = new Map<string, Promise<unknown>>()

export class LibraryStore {
  constructor(readonly library: Library, readonly dataDir: string, readonly events?: Events, readonly now: () => Date = () => new Date()) {}

  get trashRoot(): string {
    return path.join(this.dataDir, 'trash')
  }

  /** One change at a time: each runs after the previous one finished, whatever it returned. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.dataDir)
    const next = (chains.get(key) ?? Promise.resolve()).then(work, work)
    chains.set(key, next.catch(() => undefined))
    return next
  }

  /** Each change to recordings goes in the workspace's one activity log (it never fails the change). */
  private async log(action: string, ids: readonly string[], detail?: string, by?: ActivityNote): Promise<void> {
    for (const id of ids) await logActivity(this.dataDir, { actor: by?.actor ?? 'owner', action: by?.action ?? action, target: id, detail: by?.detail ?? detail }, this.now())
  }

  async org(): Promise<Org> {
    return (await readFeatureJson(this.dataDir, FEATURE_ID, 'organisation', OrgSchema)) ?? emptyOrg()
  }

  private async changeOrg<T>(change: (org: Org) => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      const org = await this.org()
      const result = await change(org)
      await writeFeatureJson(this.dataDir, FEATURE_ID, 'organisation', OrgSchema, org)
      return result
    })
  }

  async settings(): Promise<LibrarySettings> {
    return (await readFeatureJson(this.dataDir, FEATURE_ID, 'settings', SettingsSchema)) ?? defaultSettings()
  }

  async setSettings(value: LibrarySettings): Promise<LibrarySettings> {
    return this.serial(() => writeFeatureJson(this.dataDir, FEATURE_ID, 'settings', SettingsSchema, value))
  }

  private static place(org: Org, id: string): Placement {
    if (!REC_ID.test(id)) throw new LibraryError(400, `not a recording id: ${id}`)
    org.placements[id] ??= emptyPlacement()
    return org.placements[id]!
  }

  private async mustExist(id: string): Promise<void> {
    if (!REC_ID.test(id) || !(await this.library.exists(id))) throw new LibraryError(404, `no recording ${id}`)
  }

  // Folders ------------------------------------------------------------------------------------------------------

  async createFolder(name: string, parentId?: string, spaceId?: string): Promise<Folder> {
    return this.changeOrg((org) => {
      const parent = parentId ? org.folders.find((f) => f.id === parentId) : undefined
      if (parentId && !parent) throw new LibraryError(404, `no folder ${parentId}`)
      const space = parent ? parent.spaceId : spaceId
      if (space && !org.spaces.some((s) => s.id === space) && space !== ALL_SPACE) throw new LibraryError(404, `no space ${space}`)
      const folder: Folder = { id: orgId(name, (id) => org.folders.some((f) => f.id === id)), name: name.trim().slice(0, 120), parentId, spaceId: space, createdAt: this.now().toISOString() }
      org.folders.push(folder)
      return folder
    })
  }

  async renameFolder(id: string, name: string): Promise<Folder> {
    return this.changeOrg((org) => {
      const folder = org.folders.find((f) => f.id === id)
      if (!folder) throw new LibraryError(404, `no folder ${id}`)
      folder.name = name.trim().slice(0, 120)
      return folder
    })
  }

  /**
   * Move a folder under another (or to the top, parentId undefined). A folder stays in its place: the library or its
   * space (Loom's rule); a folder never moves under itself or one of its own subfolders.
   */
  async moveFolder(id: string, parentId: string | undefined): Promise<Folder> {
    return this.changeOrg((org) => {
      const folder = org.folders.find((f) => f.id === id)
      if (!folder) throw new LibraryError(404, `no folder ${id}`)
      if (parentId) {
        const parent = org.folders.find((f) => f.id === parentId)
        if (!parent) throw new LibraryError(404, `no folder ${parentId}`)
        if (parent.spaceId !== folder.spaceId) throw new LibraryError(409, 'a folder stays in its library or space; move its recordings instead')
        for (let at: Folder | undefined = parent; at; at = org.folders.find((f) => f.id === at!.parentId)) {
          if (at.id === id) throw new LibraryError(409, 'a folder cannot go inside itself')
        }
      }
      folder.parentId = parentId
      return folder
    })
  }

  /** Delete a folder and its subfolders; their recordings go back to the top of the library (nothing is deleted). */
  async deleteFolder(id: string): Promise<string[]> {
    return this.changeOrg((org) => {
      if (!org.folders.some((f) => f.id === id)) throw new LibraryError(404, `no folder ${id}`)
      const gone = new Set([id])
      for (let grew = true; grew;) {
        grew = false
        for (const f of org.folders) if (f.parentId && gone.has(f.parentId) && !gone.has(f.id)) { gone.add(f.id); grew = true }
      }
      org.folders = org.folders.filter((f) => !gone.has(f.id))
      for (const p of Object.values(org.placements)) if (p.folderId && gone.has(p.folderId)) p.folderId = undefined
      return [...gone]
    })
  }

  // Spaces -------------------------------------------------------------------------------------------------------

  async createSpace(input: { name: string; visibility: 'open' | 'closed'; kind: 'local' | 'synced'; syncPath?: string; owner?: string }): Promise<Space> {
    const syncPath = input.kind === 'synced' ? await checkDirectory(input.syncPath) : undefined
    return this.changeOrg((org) => {
      const owner = input.owner?.trim() || 'me'
      const space: Space = {
        id: orgId(input.name, (id) => org.spaces.some((s) => s.id === id)),
        name: input.name.trim().slice(0, 120), visibility: input.visibility, kind: input.kind, syncPath,
        members: [owner], admins: [owner], archived: false, createdAt: this.now().toISOString(),
      }
      org.spaces.push(space)
      return space
    })
  }

  /**
   * Space admin: rename, archive or unarchive, open to closed (never closed to open, as in Loom), members. Only an
   * admin of the space may change it; the all-company space cannot be changed.
   */
  async updateSpace(id: string, by: string, change: { name?: string; archived?: boolean; visibility?: 'open' | 'closed'; members?: string[]; admins?: string[] }): Promise<Space> {
    return this.changeOrg((org) => {
      if (id === ALL_SPACE) throw new LibraryError(409, 'the all-company space cannot be changed')
      const space = org.spaces.find((s) => s.id === id)
      if (!space) throw new LibraryError(404, `no space ${id}`)
      if (!space.admins.includes(by)) throw new LibraryError(403, `${by} is not an admin of ${space.name}`)
      if (change.visibility === 'open' && space.visibility === 'closed') throw new LibraryError(409, 'a closed space stays closed')
      if (change.name !== undefined) space.name = change.name.trim().slice(0, 120)
      if (change.archived !== undefined) space.archived = change.archived
      if (change.visibility) space.visibility = change.visibility
      if (change.admins) space.admins = [...new Set(change.admins)]
      if (change.members) space.members = [...new Set([...change.members, ...space.admins])]
      if (space.admins.length === 0) throw new LibraryError(409, 'a space keeps at least one admin')
      return space
    })
  }

  /**
   * Make a person a member of some spaces (an accepted invitation, an approved join): no admin needed, the spaces
   * named must exist; the all-company space has every active person already. Returns the spaces joined.
   */
  async addMember(email: string, spaceIds: readonly string[]): Promise<string[]> {
    const who = email.trim().toLowerCase()
    return this.changeOrg((org) => {
      const joined: string[] = []
      for (const space of org.spaces) {
        if (!spaceIds.includes(space.id) || space.archived) continue
        if (!space.members.includes(who)) space.members.push(who)
        joined.push(space.id)
      }
      return joined
    })
  }

  /** Take a person out of every space they are in (they left); an admin of a space who leaves hands nothing over, the owner can still manage it. */
  async removeMember(email: string): Promise<string[]> {
    const who = email.trim().toLowerCase()
    return this.changeOrg((org) => {
      const left: string[] = []
      for (const space of org.spaces) {
        if (!space.members.includes(who) && !space.admins.includes(who)) continue
        space.members = space.members.filter((m) => m !== who)
        space.admins = space.admins.filter((m) => m !== who)
        if (space.admins.length === 0) space.admins = ['me']
        if (!space.members.includes('me') && space.admins.includes('me')) space.members.push('me')
        left.push(space.id)
      }
      return left
    })
  }

  /** Remove every space and the folders inside them (a workspace was deleted); recordings stay in the library. Returns the space ids. */
  async clearSpaces(): Promise<string[]> {
    return this.changeOrg((org) => {
      const ids = org.spaces.map((s) => s.id)
      const folders = new Set(org.folders.filter((f) => f.spaceId !== undefined).map((f) => f.id))
      org.folders = org.folders.filter((f) => !folders.has(f.id))
      org.spaces = []
      for (const p of Object.values(org.placements)) {
        p.spaces = []
        if (p.folderId && folders.has(p.folderId)) p.folderId = undefined
      }
      return ids
    })
  }

  /** Delete a space (admins only): its folders go with it; recordings stay in the library. */
  async deleteSpace(id: string, by: string): Promise<void> {
    await this.changeOrg((org) => {
      if (id === ALL_SPACE) throw new LibraryError(409, 'the all-company space cannot be deleted')
      const space = org.spaces.find((s) => s.id === id)
      if (!space) throw new LibraryError(404, `no space ${id}`)
      if (!space.admins.includes(by)) throw new LibraryError(403, `${by} is not an admin of ${space.name}`)
      const folders = new Set(org.folders.filter((f) => f.spaceId === id).map((f) => f.id))
      org.folders = org.folders.filter((f) => !folders.has(f.id))
      org.spaces = org.spaces.filter((s) => s.id !== id)
      for (const p of Object.values(org.placements)) {
        p.spaces = p.spaces.filter((s) => s !== id)
        if (p.folderId && folders.has(p.folderId)) p.folderId = undefined
      }
    })
  }

  // Placement ----------------------------------------------------------------------------------------------------

  /**
   * Put recordings somewhere. mode 'move': into one folder (and that folder's space), leaving any other space; mode
   * 'add': share to a space as well, keeping where they are. A moved recording still shows in the library.
   */
  async place(ids: string[], target: { folderId?: string; spaceId?: string; mode: 'move' | 'add' }): Promise<Record<string, Placement>> {
    for (const id of ids) await this.mustExist(id)
    return this.changeOrg((org) => {
      const folder = target.folderId ? org.folders.find((f) => f.id === target.folderId) : undefined
      if (target.folderId && !folder) throw new LibraryError(404, `no folder ${target.folderId}`)
      const spaceId = folder?.spaceId ?? target.spaceId
      if (spaceId && spaceId !== ALL_SPACE) {
        const space = org.spaces.find((s) => s.id === spaceId)
        if (!space) throw new LibraryError(404, `no space ${spaceId}`)
        if (space.archived) throw new LibraryError(409, `${space.name} is archived`)
      }
      const out: Record<string, Placement> = {}
      for (const id of ids) {
        const p = LibraryStore.place(org, id)
        if (target.mode === 'move') {
          p.folderId = folder?.id
          p.spaces = spaceId ? [spaceId] : []
        } else if (spaceId && !p.spaces.includes(spaceId)) {
          p.spaces.push(spaceId)
        }
        out[id] = p
      }
      return out
    })
  }

  async unshare(ids: string[], spaceId: string): Promise<void> {
    await this.changeOrg((org) => {
      for (const id of ids) {
        const p = LibraryStore.place(org, id)
        p.spaces = p.spaces.filter((s) => s !== spaceId)
        const folder = org.folders.find((f) => f.id === p.folderId)
        if (folder?.spaceId === spaceId) p.folderId = undefined
      }
    })
  }

  async tag(ids: string[], add: string[], remove: string[] = []): Promise<Record<string, string[]>> {
    const plus = add.map(normaliseTag)
    if (plus.some((t) => t === undefined)) throw new LibraryError(400, 'a tag is a word of letters, digits, dashes or underscores')
    const minus = new Set(remove.map((t) => normaliseTag(t) ?? t))
    for (const id of ids) await this.mustExist(id)
    return this.changeOrg((org) => {
      const out: Record<string, string[]> = {}
      for (const id of ids) {
        const p = LibraryStore.place(org, id)
        p.tags = [...new Set([...p.tags.filter((t) => !minus.has(t)), ...(plus as string[])])].slice(0, 50)
        out[id] = p.tags
      }
      return out
    })
  }

  async pinTag(tag: string, pinned: boolean): Promise<string[]> {
    const t = normaliseTag(tag)
    if (!t) throw new LibraryError(400, `not a tag: ${tag}`)
    return this.changeOrg((org) => {
      org.pinnedTags = pinned ? [...new Set([...org.pinnedTags, t])] : org.pinnedTags.filter((x) => x !== t)
      return org.pinnedTags
    })
  }

  async archive(ids: string[], archived: boolean, by?: ActivityNote): Promise<string[]> {
    for (const id of ids) await this.mustExist(id)
    const done = await this.changeOrg((org) => {
      for (const id of ids) LibraryStore.place(org, id).archivedAt = archived ? this.now().toISOString() : undefined
      return ids
    })
    await this.log(archived ? 'archived' : 'unarchived', done, undefined, by)
    return done
  }

  // Trash --------------------------------------------------------------------------------------------------------

  private trashFolder(id: string): string {
    if (!REC_ID.test(id)) throw new LibraryError(400, `not a recording id: ${id}`)
    return path.join(this.trashRoot, id)
  }

  /** Move recordings to <data>/trash/<id>; their folder, files and every feature's sidecar go with them. */
  async trash(ids: string[], by?: ActivityNote): Promise<string[]> {
    for (const id of ids) await this.mustExist(id)
    await mkdir(this.trashRoot, { recursive: true, mode: 0o700 })
    const done = await this.changeOrg(async (org) => {
      for (const id of ids) {
        await rm(this.trashFolder(id), { recursive: true, force: true })
        await rename(this.library.folder(id), this.trashFolder(id))
        LibraryStore.place(org, id).trashedAt = this.now().toISOString()
      }
      return ids
    })
    await this.log('trashed', done, undefined, by)
    return done
  }

  /** Move recordings back from the Trash to where they were (their folder and spaces were kept). */
  async restore(ids: string[]): Promise<string[]> {
    return this.changeOrg(async (org) => {
      for (const id of ids) {
        const from = this.trashFolder(id)
        if (!(await stat(path.join(from, 'recording.json')).then(() => true, () => false))) throw new LibraryError(404, `${id} is not in the Trash`)
        if (await this.library.exists(id)) throw new LibraryError(409, `a recording ${id} is already in the library`)
        await mkdir(this.library.root, { recursive: true, mode: 0o700 })
        await rm(this.library.folder(id), { recursive: true, force: true })
        await rename(from, this.library.folder(id))
        const p = LibraryStore.place(org, id)
        p.trashedAt = undefined
      }
      return ids
    }).then(async (done) => { await this.log('restored', done); return done })
  }

  async trashList(): Promise<TrashEntry[]> {
    const org = await this.org()
    const names = await readdir(this.trashRoot).catch(() => [] as string[])
    const out: TrashEntry[] = []
    for (const name of names.filter((n) => REC_ID.test(n))) {
      try {
        const recording = RecordingSchema.parse(JSON.parse(await readFile(path.join(this.trashRoot, name, 'recording.json'), 'utf8')))
        const info = await stat(path.join(this.trashRoot, name))
        out.push({ recording, trashedAt: org.placements[name]?.trashedAt ?? new Date(info.mtimeMs).toISOString() })
      } catch {
        // an unreadable folder in the Trash is left alone
      }
    }
    return out.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt))
  }

  /** Delete recordings in the Trash for good (all of them when ids is undefined). */
  async purge(ids?: string[]): Promise<string[]> {
    const list = ids ?? (await this.trashList()).map((t) => t.recording.id)
    return this.changeOrg(async (org) => {
      const gone: string[] = []
      for (const id of list) {
        const dir = this.trashFolder(id)
        if (!(await stat(dir).then(() => true, () => false))) continue
        await rm(dir, { recursive: true, force: true })
        delete org.placements[id]
        gone.push(id)
        try { this.events?.emit('removed', id) } catch { /* listeners must not fail a purge */ }
      }
      await this.dropFromPlaylists(gone)
      return gone
    }).then(async (gone) => { await this.log('deleted', gone, 'emptied from the Trash'); return gone })
  }

  /** Empty what has been in the Trash longer than the setting allows. */
  async sweepTrash(): Promise<string[]> {
    const { trashDays } = await this.settings()
    if (trashDays === 0) return []
    const cutoff = this.now().getTime() - trashDays * DAY
    const old = (await this.trashList()).filter((t) => new Date(t.trashedAt).getTime() <= cutoff).map((t) => t.recording.id)
    return old.length === 0 ? [] : this.purge(old)
  }

  // Duplicate, rename ---------------------------------------------------------------------------------------------

  /**
   * A duplicate's place (R4-16): the edit feature makes the copy (POST /api/edit/:id/duplicate, the one Duplicate);
   * the library then gives it the original's folder, spaces and tags, never its archive or Trash state.
   */
  async copyPlacement(from: string, to: string): Promise<Placement | undefined> {
    await this.mustExist(from)
    await this.mustExist(to)
    const placed = await this.changeOrg((org) => {
      const p = org.placements[from]
      if (!p) return undefined
      const copy: Placement = { ...p, spaces: [...p.spaces], tags: [...p.tags], archivedAt: undefined, trashedAt: undefined }
      org.placements[to] = copy
      return copy
    })
    await this.log('duplicated', [to], `copy of ${from}`)
    return placed
  }

  /** A new title through the one rename (src/mcp/tools.ts renameRecording, also formrec_rename and documents' PATCH). */
  async rename(id: string, title: string): Promise<Recording> {
    let saved: Recording
    try {
      saved = (await renameRecording(this.library, id, { title })).recording
    } catch (error) {
      if (error instanceof RenameError) throw new LibraryError(error.status, error.message)
      throw error
    }
    await this.log('renamed', [id], saved.title)
    return saved
  }

  // Playlists ----------------------------------------------------------------------------------------------------

  async playlists(): Promise<Playlist[]> {
    return (await readFeatureJson(this.dataDir, FEATURE_ID, 'playlists', PlaylistsSchema))?.playlists ?? []
  }

  private async changePlaylists<T>(change: (list: Playlist[]) => T): Promise<T> {
    return this.serial(async () => {
      const list = await this.playlists()
      const out = change(list)
      await writeFeatureJson(this.dataDir, FEATURE_ID, 'playlists', PlaylistsSchema, { playlists: list })
      return out
    })
  }

  async createPlaylist(name: string, description = '', items: string[] = []): Promise<Playlist> {
    for (const id of items) await this.mustExist(id)
    return this.changePlaylists((list) => {
      const p: Playlist = { id: orgId(name, (id) => list.some((x) => x.id === id)), name: name.trim().slice(0, 120), description: description.slice(0, 2000), items: [...new Set(items)], createdAt: this.now().toISOString() }
      list.push(p)
      return p
    })
  }

  async updatePlaylist(id: string, change: { name?: string; description?: string; items?: string[]; add?: string[] }): Promise<Playlist> {
    for (const r of [...(change.items ?? []), ...(change.add ?? [])]) await this.mustExist(r)
    return this.changePlaylists((list) => {
      const p = list.find((x) => x.id === id)
      if (!p) throw new LibraryError(404, `no playlist ${id}`)
      if (change.name !== undefined) p.name = change.name.trim().slice(0, 120)
      if (change.description !== undefined) p.description = change.description.slice(0, 2000)
      if (change.items) p.items = [...new Set(change.items)]
      if (change.add) p.items = [...new Set([...p.items, ...change.add])]
      return p
    })
  }

  async deletePlaylist(id: string): Promise<void> {
    await this.changePlaylists((list) => {
      const at = list.findIndex((x) => x.id === id)
      if (at < 0) throw new LibraryError(404, `no playlist ${id}`)
      list.splice(at, 1)
    })
  }

  private async dropFromPlaylists(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const list = await this.playlists()
    if (!list.some((p) => p.items.some((i) => ids.includes(i)))) return
    for (const p of list) p.items = p.items.filter((i) => !ids.includes(i))
    await writeFeatureJson(this.dataDir, FEATURE_ID, 'playlists', PlaylistsSchema, { playlists: list })
  }

  // History ------------------------------------------------------------------------------------------------------

  /**
   * The History tab and view counts, read from the one play log (engage's plays.json, each play logged once by the
   * player): the recently watched recordings newest first (since the history was last cleared), and per recording the
   * number of plays (viewing sessions that started).
   */
  async history(): Promise<History> {
    const plays = await readPlays(this.dataDir)
    const cleared = (await readFeatureJson(this.dataDir, FEATURE_ID, 'history-cleared', ClearedSchema).catch(() => undefined))?.at ?? ''
    const views: Record<string, number> = {}
    const sessions = new Set<string>()
    for (const p of plays) {
      if (p.type !== 'start' || !REC_ID.test(p.recordingId) || sessions.has(`${p.recordingId} ${p.viewId}`)) continue
      sessions.add(`${p.recordingId} ${p.viewId}`)
      views[p.recordingId] = (views[p.recordingId] ?? 0) + 1
    }
    const entries = playHistory(plays.filter((p) => p.at > cleared && REC_ID.test(p.recordingId))).map((e) => ({ id: e.recordingId, at: e.at }))
    return HistorySchema.parse({ entries, views })
  }

  /**
   * A recording was opened in the player. The play itself is logged once, by the player's play log (engage), so this
   * writes nothing; it answers with the history as it stands.
   */
  async viewed(id: string): Promise<History> {
    await this.mustExist(id)
    return this.history()
  }

  /** Clear the History tab (the view counts stay): plays before now are no longer listed. */
  async clearHistory(): Promise<void> {
    await this.serial(async () => {
      await writeFeatureJson(this.dataDir, FEATURE_ID, 'history-cleared', ClearedSchema, { at: this.now().toISOString() })
    })
  }

  /** Record where an import came from (and, for a folder import, the file so a re-scan skips it). */
  async noteImport(id: string, from: string, file?: { path: string; size: number; mtimeMs: number }): Promise<void> {
    await this.changeOrg((org) => {
      LibraryStore.place(org, id).importedFrom = from.slice(0, 2048)
      if (file) org.imported = [...org.imported.filter((f) => f.path !== file.path), { ...file, id }].slice(-20000)
    })
  }

  /** Record when a synced space last finished a pass with its folder. */
  async noteSynced(spaceId: string, at: string): Promise<void> {
    await this.changeOrg((org) => {
      const space = org.spaces.find((s) => s.id === spaceId)
      if (space) space.syncedAt = at
    })
  }

  /** Forget a recording deleted outside the library view (the core DELETE route). */
  async forget(id: string): Promise<void> {
    const org = await this.org()
    if (!org.placements[id] || org.placements[id]!.trashedAt) return
    await this.changeOrg((o) => { delete o.placements[id] })
  }
}

// The small read and write API other features use (the workspace's retention sweep and its Trash routes), so the
// library's organisation.json stays the one record of folders, archive marks and the Trash. ---------------------

/** The folder a recording is placed in (the library's folder id), or undefined when it is at the top. */
export async function folderOf(library: Library, dataDir: string, id: string): Promise<string | undefined> {
  return (await new LibraryStore(library, dataDir).org()).placements[id]?.folderId
}

/** When a recording was archived in the library (its Archive tab), or undefined. */
export async function archivedAt(library: Library, dataDir: string, id: string): Promise<string | undefined> {
  return (await new LibraryStore(library, dataDir).org()).placements[id]?.archivedAt
}

/** Archive (or unarchive) recordings: they move to the library's Archive tab. */
export function archive(library: Library, dataDir: string, ids: string[], archived = true, now: () => Date = () => new Date(), by?: ActivityNote): Promise<string[]> {
  return new LibraryStore(library, dataDir, library.events, now).archive(ids, archived, by)
}

/** Move recordings to the library's one Trash (restorable from its Trash tab). */
export function trash(library: Library, dataDir: string, ids: string[], now: () => Date = () => new Date(), by?: ActivityNote): Promise<string[]> {
  return new LibraryStore(library, dataDir, library.events, now).trash(ids, by)
}

/** Bring recordings back from the Trash, to where they were. */
export function restore(library: Library, dataDir: string, ids: string[]): Promise<string[]> {
  return new LibraryStore(library, dataDir, library.events).restore(ids)
}

/** What is in the Trash, newest first. */
export function trashList(library: Library, dataDir: string): Promise<TrashEntry[]> {
  return new LibraryStore(library, dataDir).trashList()
}

/** An existing directory, given as an absolute path; "~/" means the home folder. */
export async function checkDirectory(input: string | undefined): Promise<string> {
  if (!input) throw new LibraryError(400, 'a folder is needed')
  const home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? ''
  const full = input.startsWith('~/') ? path.join(home, input.slice(2)) : input
  if (!path.isAbsolute(full)) throw new LibraryError(400, `give a full path: ${input}`)
  const info = await stat(full).catch(() => undefined)
  if (!info?.isDirectory()) throw new LibraryError(404, `not a folder: ${input}`)
  return path.resolve(full)
}
