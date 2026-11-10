/**
 * Who owns a recording (R4-26, R4-27): an `owner` field on recording.json and on the recording's share record. Absent
 * means the owner of this computer; otherwise a person's email. Changing the owner rewrites only that field: the
 * share id, the link, the views and the comments stay as they are, so every link keeps working. recording.json is
 * rewritten in place without announcing a save, so nothing downstream treats a transfer as a new recording.
 */
import path from 'node:path'
import { atomicWrite, type Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { ShareSchema } from '../share/model.js'
import { getShare } from '../share/store.js'
import { writeSidecar } from '../store.js'

/** The owner of this computer, as an owner value. */
export const COMPUTER_OWNER = 'owner'

export function ownerOf(rec: Pick<Recording, 'owner'>): string {
  return rec.owner ?? COMPUTER_OWNER
}

/** Set a recording's owner (and its share's). 'owner' (or undefined) hands it to the person at this computer. */
export async function setRecordingOwner(library: Library, recordingId: string, owner: string | undefined): Promise<void> {
  const rec = await library.get(recordingId)
  if (!rec) throw new Error(`no recording ${recordingId}`)
  const value = owner === undefined || owner === COMPUTER_OWNER ? undefined : owner.trim().toLowerCase()
  const next: Recording = { ...rec, owner: value }
  if (value === undefined) delete next.owner
  await atomicWrite(path.join(library.folder(recordingId), 'recording.json'), `${JSON.stringify(next, null, 2)}\n`)
  const share = await getShare(library, recordingId).catch(() => undefined)
  if (share) {
    const shared = { ...share, owner: value }
    if (value === undefined) delete shared.owner
    await writeSidecar(library, recordingId, 'share', ShareSchema, shared)
  }
}

/** The ids of the recordings a person owns (their email), newest first. */
export async function recordingsOwnedBy(library: Library, email: string): Promise<string[]> {
  const e = email.trim().toLowerCase()
  return (await library.list()).filter((r) => r.owner?.toLowerCase() === e).map((r) => r.id)
}
