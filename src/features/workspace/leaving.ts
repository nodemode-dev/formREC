/**
 * Leaving and closing (R4-26, R4-27, R4-29).
 *
 * A person leaves in two steps, like Loom: deactivate (they are kept and let nowhere), then delete, choosing what
 * happens to what they made: transfer their recordings and shares to another person or to the owner (an `owner`
 * field changes; every link keeps working), or delete them (moved to the library's Trash, restorable until the Trash
 * empties). FormRec moves everything, as Loom Enterprise does: recordings, their shares, and their place in spaces.
 *
 * Deleting a workspace clears its people, invitations, spaces and policies after the workspace's name is typed, and
 * keeps the recordings unless asked (then they go to the Trash). The activity log is kept: it is the record of this.
 */
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { featureDir, writeFeatureJson } from '../store.js'
import { LibraryStore, trash } from '../library/store.js'
import { logActivity } from './activity.js'
import { deletePerson, PeopleError, PeopleSchema, readAccount, readPeople, savePeople } from './people.js'
import { COMPUTER_OWNER, recordingsOwnedBy, setRecordingOwner } from './ownership.js'
import { DEFAULT_BRANDING, FEATURE_ID, DEFAULT_POLICY, PolicySchema, BrandingSchema } from './policy.js'
import { readProfiles } from './profiles.js'

export const ContentChoiceSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('transfer'), to: z.string().trim().toLowerCase().max(254) }),
  z.object({ action: z.literal('delete') }),
])
export type ContentChoice = z.infer<typeof ContentChoiceSchema>

export interface LeaveResult {
  email: string
  transferred: string[]
  trashed: string[]
  to?: string
  spacesLeft: string[]
  /** What the relay did for this person's published recordings and key (the team library's hook), when one answered. */
  relay?: unknown
}

/** What a feature that keeps things elsewhere (the team library on a relay) is told when a person is deleted. */
export interface Leaving {
  email: string
  action: 'transfer' | 'delete'
  /** The receiver of a transfer: 'owner' or an active person's email. */
  to?: string
}
export type LeaveHook = (env: { library: Library; dataDir: string; now?: () => Date; fetch?: typeof fetch }, leaving: Leaving) => Promise<unknown>
const hooks: LeaveHook[] = []

/** Register what runs after a person is deleted, once the local hand-over is done (the relay recordings and key). */
export function onPersonLeaving(hook: LeaveHook): void {
  if (!hooks.includes(hook)) hooks.push(hook)
}

/**
 * Delete a deactivated person. `content` says what happens to their recordings: transfer them to `to` (the owner, as
 * 'owner', or another active person's email) or delete them. The caller types the person's email to confirm.
 */
export async function removePerson(env: { library: Library; dataDir: string; now?: () => Date; fetch?: typeof fetch }, id: string, confirmEmail: string, content: ContentChoice, by = 'owner'): Promise<LeaveResult> {
  const now = env.now ?? (() => new Date())
  const choice = ContentChoiceSchema.parse(content)
  const { people } = await readPeople(env.dataDir)
  const found = people.find((p) => p.id === id)
  if (!found) throw new PeopleError(404, `no person ${id}`)
  if (found.active) throw new PeopleError(409, 'deactivate this person first')
  if (confirmEmail.trim().toLowerCase() !== found.email) throw new PeopleError(400, 'type the person\'s email to confirm')
  let to: string | undefined
  if (choice.action === 'transfer') {
    const account = await readAccount(env.dataDir)
    to = choice.to === COMPUTER_OWNER || (account.email !== '' && choice.to === account.email.toLowerCase()) ? COMPUTER_OWNER : choice.to
    if (to !== COMPUTER_OWNER && !people.some((p) => p.email === to && p.active)) throw new PeopleError(400, `${choice.to} is not an active person to hand the recordings to`)
    if (to === found.email) throw new PeopleError(400, 'choose someone else to receive the recordings')
  }
  const owned = await recordingsOwnedBy(env.library, found.email)
  const transferred: string[] = []
  const trashed: string[] = []
  if (choice.action === 'transfer') {
    for (const rid of owned) { await setRecordingOwner(env.library, rid, to); transferred.push(rid) }
  } else if (owned.length > 0) {
    trashed.push(...await trash(env.library, env.dataDir, owned, now, { actor: by, action: 'trashed', detail: `${found.email} was deleted` }))
  }
  const spacesLeft = await new LibraryStore(env.library, env.dataDir).removeMember(found.email).catch(() => [] as string[])
  await deletePerson(env.dataDir, id, confirmEmail)
  // The relay holds recordings published with this person's key: they change hands too and the key is revoked.
  let relay: unknown
  for (const hook of hooks) {
    relay = await hook(env, { email: found.email, action: choice.action, ...(to ? { to } : {}) }).catch((error: Error) => ({ error: error.message }))
  }
  await logActivity(env.dataDir, {
    actor: by, action: 'person-deleted', target: found.email,
    detail: choice.action === 'transfer' ? `${transferred.length} recordings handed to ${to}` : `${trashed.length} recordings moved to the Trash`,
  }, now())
  return { email: found.email, transferred, trashed, ...(to ? { to } : {}), spacesLeft, ...(relay === undefined ? {} : { relay }) }
}

/** The name the person types to delete this workspace: its profile's name, else "Personal". */
export async function workspaceName(dataDir: string): Promise<string> {
  const { list } = await readProfiles(dataDir)
  const here = path.resolve(dataDir)
  return list.profiles.find((p) => path.resolve(p.dir) === here)?.name ?? 'Personal'
}

export interface WorkspaceDeleted {
  people: number
  spaces: number
  trashedRecordings: number
}

/**
 * Delete the workspace's people, invitations, spaces, memberships, policies and branding. The recordings stay unless
 * `recordings` is true (then they go to the Trash). `confirm` must be the workspace's name, typed.
 */
export async function deleteWorkspace(env: { library: Library; dataDir: string; now?: () => Date }, confirm: string, recordings = false, by = 'owner'): Promise<WorkspaceDeleted> {
  const now = env.now ?? (() => new Date())
  const name = await workspaceName(env.dataDir)
  if (confirm.trim() !== name) throw new PeopleError(400, `type the workspace's name, ${name}, to confirm`)
  const { people } = await readPeople(env.dataDir)
  const spaces = await new LibraryStore(env.library, env.dataDir).clearSpaces()
  await savePeople(env.dataDir, PeopleSchema.parse({}))
  await writeFeatureJson(env.dataDir, FEATURE_ID, 'policy', PolicySchema, DEFAULT_POLICY)
  await writeFeatureJson(env.dataDir, FEATURE_ID, 'branding', BrandingSchema, DEFAULT_BRANDING)
  const dir = await featureDir(env.dataDir, FEATURE_ID)
  await rm(path.join(dir, 'logo.png'), { force: true })
  await rm(path.join(dir, 'logo.jpg'), { force: true })
  await rm(path.join(dir, 'visibility.json'), { force: true })
  let trashedRecordings = 0
  if (recordings) {
    const ids = (await env.library.list()).map((r) => r.id)
    if (ids.length > 0) trashedRecordings = (await trash(env.library, env.dataDir, ids, now, { actor: by, action: 'trashed', detail: 'workspace deleted' })).length
  }
  await logActivity(env.dataDir, {
    actor: by, action: 'workspace-deleted', target: name,
    detail: `${people.length} people, ${spaces.length} spaces cleared; ${recordings ? `${trashedRecordings} recordings moved to the Trash` : 'recordings kept'}`,
  }, now())
  return { people: people.length, spaces: spaces.length, trashedRecordings }
}
