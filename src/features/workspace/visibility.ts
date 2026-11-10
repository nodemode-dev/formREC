/**
 * Who may see which recording (R4-05, R4-06): open and closed spaces, the all-company space, and the one function
 * every share server asks, `maySeeRecording`. A recording placed in a closed space is visible only to that space's
 * members (and to the owner and admins); a recording in no closed space is visible to the whole workspace. The
 * share access code (share/access.ts mayOpenWorkspace) calls it for recordings shared as 'workspace'.
 *
 * The view is built from the library's spaces (library/organisation.json) and the people (people.json) on the
 * owner's computer. The owner's relay sync pushes a trimmed copy (`snapshotOf`) next to the people, and a relay
 * reads that copy (workspace/visibility.json) in place of an organisation it does not have, so both enforce the
 * same rule. Members of a space are people's emails; the space 'all' holds every active person.
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { OrgSchema, ALL_SPACE } from '../library/model.js'
import { readAccount, readPeople } from './people.js'
import { readTeamOverlay } from '../teamsync/overlay.js'
import { FEATURE_ID } from './policy.js'

export { ALL_SPACE }

export const VisibilitySchema = z.object({
  /** Closed spaces by id: the emails that are members or admins of each. */
  closed: z.record(z.string().max(41), z.array(z.string().max(254)).max(5000)).default({}),
  /** Recording id to the closed spaces it sits in (recordings in no closed space are not listed). */
  placed: z.record(z.string().max(81), z.array(z.string().max(41)).max(100)).default({}),
  /** The owner's and admins' emails: they see every recording. */
  admins: z.array(z.string().max(254)).max(1000).default([]),
})
export type Visibility = z.infer<typeof VisibilitySchema>

export const emptyVisibility = (): Visibility => VisibilitySchema.parse({})

/**
 * Whether an email may see a recording shared to the workspace. The one answer: admins and the owner always; a
 * recording in a closed space only its members; any other recording everyone the workspace admits.
 */
export function maySeeRecording(v: Visibility, email: string, recordingId: string | undefined): boolean {
  const e = email.trim().toLowerCase()
  if (v.admins.includes(e)) return true
  const spaces = recordingId ? v.placed[recordingId] : undefined
  if (!spaces || spaces.length === 0) return true
  return spaces.some((s) => v.closed[s]?.includes(e))
}

/** The visibility on the owner's computer: spaces from the library, people from the workspace. */
export async function buildVisibility(dataDir: string): Promise<Visibility> {
  const org = await readFeatureJson(dataDir, 'library', 'organisation', OrgSchema).catch(() => undefined)
  const { people } = await readPeople(dataDir).catch(() => ({ people: [] as { email: string; role: string; active: boolean }[] }))
  const account = await readAccount(dataDir).catch(() => undefined)
  const admins = [...people.filter((p) => p.active && p.role === 'admin').map((p) => p.email), ...(account?.email ? [account.email.toLowerCase()] : [])]
  if (!org) return VisibilitySchema.parse({ admins })
  const closed: Record<string, string[]> = {}
  for (const s of org.spaces) if (s.visibility === 'closed' && !s.archived) closed[s.id] = [...new Set([...s.members, ...s.admins].map((m) => m.toLowerCase()))]
  const placed: Record<string, string[]> = {}
  for (const [id, p] of Object.entries(org.placements)) {
    if (p.trashedAt) continue
    const inClosed = p.spaces.filter((s) => closed[s])
    if (inClosed.length > 0) placed[id] = inClosed
  }
  return VisibilitySchema.parse({ closed, placed, admins })
}

/** What a share server reads: the pushed copy when there is one (a relay), else what this computer's files say. */
export async function readVisibility(dataDir: string): Promise<Visibility> {
  const pushed = await readFeatureJson(dataDir, FEATURE_ID, 'visibility', VisibilitySchema).catch(() => undefined)
  const base = pushed ?? (await buildVisibility(dataDir))
  // A relay also knows the closed team spaces creators placed recordings in (teamsync/overlay.ts).
  const team = await readTeamOverlay(dataDir)
  const placed = { ...base.placed }
  for (const [id, spaces] of Object.entries(team.placed)) placed[id] = [...new Set([...(placed[id] ?? []), ...spaces])]
  return { ...base, closed: { ...base.closed, ...team.closed }, placed }
}

/** The copy the relay sync sends (limited to what the relay needs to decide). */
export async function snapshotVisibility(dataDir: string): Promise<Visibility> {
  return buildVisibility(dataDir)
}

export async function saveVisibilitySnapshot(dataDir: string, value: Visibility): Promise<void> {
  await writeFeatureJson(dataDir, FEATURE_ID, 'visibility', VisibilitySchema, VisibilitySchema.parse(value))
}

/** One space as the People screen shows it; the all-company space lists every active person. */
export interface SpaceView {
  id: string
  name: string
  visibility: 'open' | 'closed'
  members: string[]
  admins: string[]
  archived: boolean
  allCompany: boolean
}

export async function spacesView(dataDir: string): Promise<SpaceView[]> {
  const org = await readFeatureJson(dataDir, 'library', 'organisation', OrgSchema).catch(() => undefined)
  const { people } = await readPeople(dataDir)
  const account = await readAccount(dataDir)
  const everyone = [...(account.email ? [account.email.toLowerCase()] : []), ...people.filter((p) => p.active).map((p) => p.email)]
  const all: SpaceView = { id: ALL_SPACE, name: 'All company', visibility: 'open', members: everyone, admins: [], archived: false, allCompany: true }
  return [all, ...(org?.spaces ?? []).map((s) => ({ id: s.id, name: s.name, visibility: s.visibility, members: s.members, admins: s.admins, archived: s.archived, allCompany: false }))]
}
