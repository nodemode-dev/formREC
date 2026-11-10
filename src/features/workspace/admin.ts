/**
 * The global admin view of recordings (R4-39): every recording of the workspace with its owner and its access level,
 * and the two changes an admin makes, a new owner and a new access level. The owner's loopback API
 * (GET|PATCH /api/workspace/admin/recordings) and the share servers' /s-api/admin (for signed-in admins) both use it.
 *
 * Access level is the recording's share: 'private' (not shared), or the share's privacy (link, password, people,
 * workspace). A change to 'private' stops the share; any other goes through share's saveShare, so the workspace's
 * policy (no open links, passcode rules, expiry) still applies to what an admin sets.
 */
import type { Library } from '../../store/library.js'
import { readFeatureJson } from '../store.js'
import { OrgSchema } from '../library/model.js'
import { getShare, saveShare, stopShare } from '../share/store.js'
import { logActivity } from './activity.js'
import { PeopleError, readAccount, readPeople } from './people.js'
import { COMPUTER_OWNER, ownerOf, setRecordingOwner } from './ownership.js'

export const ACCESS_LEVELS = ['private', 'link', 'password', 'people', 'workspace'] as const
export type AccessLevel = (typeof ACCESS_LEVELS)[number]

export interface AdminRecording {
  id: string
  title: string
  createdAt: string
  durationMs: number
  owner: string
  access: AccessLevel
  shareId?: string
  spaces: string[]
}

export interface AdminFilter { owner?: string; access?: AccessLevel }

export async function adminRecordings(library: Library, filter: AdminFilter = {}): Promise<AdminRecording[]> {
  const org = await readFeatureJson(library.dataDir, 'library', 'organisation', OrgSchema).catch(() => undefined)
  const out: AdminRecording[] = []
  for (const rec of await library.list()) {
    if (org?.placements[rec.id]?.trashedAt) continue
    const share = await getShare(library, rec.id).catch(() => undefined)
    const row: AdminRecording = {
      id: rec.id, title: rec.title, createdAt: rec.createdAt, durationMs: rec.durationMs, owner: ownerOf(rec),
      access: share?.privacy ?? 'private', ...(share ? { shareId: share.shareId } : {}), spaces: org?.placements[rec.id]?.spaces ?? [],
    }
    if (filter.owner && row.owner !== filter.owner.toLowerCase()) continue
    if (filter.access && row.access !== filter.access) continue
    out.push(row)
  }
  return out
}

/** Change a recording's owner and/or access level. `by` is the actor logged: 'owner' or an admin's email. */
export async function adminChange(library: Library, dataDir: string, id: string, change: { owner?: string; access?: AccessLevel }, by = 'owner', now = new Date()): Promise<AdminRecording> {
  const rec = await library.get(id)
  if (!rec) throw new PeopleError(404, `no recording ${id}`)
  if (change.owner !== undefined) {
    const asked = change.owner.trim().toLowerCase()
    const accountEmail = (await readAccount(dataDir)).email.toLowerCase()
    const owner = asked === COMPUTER_OWNER || (accountEmail !== '' && asked === accountEmail) ? COMPUTER_OWNER : asked
    if (owner !== COMPUTER_OWNER && !(await readPeople(dataDir)).people.some((p) => p.email === owner && p.active)) {
      throw new PeopleError(400, `${asked} is not an active person of this workspace`)
    }
    const was = ownerOf(rec)
    await setRecordingOwner(library, id, owner)
    await logActivity(dataDir, { actor: by, action: 'owner-changed', target: id, detail: `${was} to ${owner}` }, now)
  }
  if (change.access !== undefined) {
    if (change.access === 'private') await stopShare(library, id)
    else await saveShare(library, id, { privacy: change.access }, 'person', now, by === 'owner' ? undefined : by)
    await logActivity(dataDir, { actor: by, action: 'access-changed', target: id, detail: change.access }, now)
  }
  const row = (await adminRecordings(library)).find((r) => r.id === id)
  if (!row) throw new PeopleError(404, `no recording ${id}`)
  return row
}
