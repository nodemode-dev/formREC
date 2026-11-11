/**
 * The library's organisation, kept in <data>/library/ and never in recording.json: folders (nested), spaces (shared
 * folders on this computer, or team folders synced through a folder the person chooses), where each recording sits,
 * tags, archive and trash state, playlists, what was watched, and the feature's settings.
 */
import { z } from 'zod'

export const FEATURE_ID = 'library'
export const REC_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
export const ORG_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
/** Tags are lower case words: letters, digits, dashes and underscores. */
export const TAG = /^[a-z0-9][a-z0-9_-]{0,39}$/
/** The space every recording on this computer can be shared to; its membership is fixed. */
export const ALL_SPACE = 'all'

const RecId = z.string().regex(REC_ID)
const OrgId = z.string().regex(ORG_ID)
const Name = z.string().trim().min(1).max(120)

export const FolderSchema = z.object({
  id: OrgId,
  name: Name,
  /** A subfolder names its parent; the parent sits in the same place (the library or the same space). */
  parentId: OrgId.optional(),
  /** Absent: the person's own library. */
  spaceId: OrgId.optional(),
  createdAt: z.string(),
})

export const SpaceSchema = z.object({
  id: OrgId,
  name: Name,
  /** open: anyone using this computer's FormRec sees it; closed: only its members (local profile names). */
  visibility: z.enum(['open', 'closed']),
  /** local: a shared folder on this computer; synced: a copy of each recording is kept in syncPath for a team. */
  kind: z.enum(['local', 'synced']),
  syncPath: z.string().max(1024).optional(),
  members: z.array(z.string().min(1).max(254)).max(5000),
  admins: z.array(z.string().min(1).max(254)).max(100),
  archived: z.boolean(),
  createdAt: z.string(),
  syncedAt: z.string().optional(),
})

export const PlacementSchema = z.object({
  folderId: OrgId.optional(),
  /** The spaces a recording is shared to (add); a move replaces this list with one space. */
  spaces: z.array(OrgId).max(100),
  tags: z.array(z.string().regex(TAG)).max(50),
  archivedAt: z.string().optional(),
  trashedAt: z.string().optional(),
  /** Where an imported video came from (a file name, or a path when imported from a folder). */
  importedFrom: z.string().max(2048).optional(),
})

export const OrgSchema = z.object({
  folders: z.array(FolderSchema).max(5000),
  spaces: z.array(SpaceSchema).max(500),
  placements: z.record(z.string().regex(REC_ID), PlacementSchema),
  pinnedTags: z.array(z.string().regex(TAG)).max(50),
  /** Files already imported from a folder, by path, size and modification time, so a re-scan skips them. */
  imported: z.array(z.object({ path: z.string().max(2048), size: z.number(), mtimeMs: z.number(), id: RecId })).max(20000),
})

export const PlaylistSchema = z.object({
  id: OrgId,
  name: Name,
  description: z.string().max(2000),
  /** Recording ids in the order they play. */
  items: z.array(RecId).max(1000),
  createdAt: z.string(),
})
export const PlaylistsSchema = z.object({ playlists: z.array(PlaylistSchema).max(500) })

export const HistorySchema = z.object({
  /** Newest first. */
  entries: z.array(z.object({ id: RecId, at: z.string() })).max(200),
  views: z.record(z.string().regex(REC_ID), z.number().int().min(0)),
})

export const SettingsSchema = z.object({
  /** Recordings in the Trash for longer than this are deleted for good; 0 keeps them until the Trash is emptied. */
  trashDays: z.number().int().min(0).max(3650),
  /** Folders scanned for new videos when FormRec starts and every hour (for example a Zoom recordings folder). */
  watchFolders: z.array(z.string().min(1).max(1024)).max(20),
})

export type Folder = z.infer<typeof FolderSchema>
export type Space = z.infer<typeof SpaceSchema>
export type Placement = z.infer<typeof PlacementSchema>
export type Org = z.infer<typeof OrgSchema>
export type Playlist = z.infer<typeof PlaylistSchema>
export type History = z.infer<typeof HistorySchema>
export type LibrarySettings = z.infer<typeof SettingsSchema>

export const emptyPlacement = (): Placement => ({ spaces: [], tags: [] })
export const emptyOrg = (): Org => ({ folders: [], spaces: [], placements: {}, pinnedTags: [], imported: [] })
export const defaultSettings = (): LibrarySettings => ({ trashDays: 30, watchFolders: [] })

/** "Sales calls" becomes "sales-calls"; a short random tail keeps ids unique. */
export function orgId(name: string, taken: (id: string) => boolean): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'item'
  if (!taken(base) && base !== ALL_SPACE) return base
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`
    if (!taken(id)) return id
  }
}

/** "#Onboarding" and " onboarding " are the same tag. */
export function normaliseTag(tag: string): string | undefined {
  const t = tag.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-')
  return TAG.test(t) ? t : undefined
}
