/**
 * The shapes the team library keeps. A recording's `teamsync.json` (next to recording.json) says where a copy came from
 * (Save a copy from a team space: the origin on the relay) or that it is a conflicted copy of a recording a shared folder
 * brought in (two computers changed the same recording; both versions are kept, the person picks one). Per computer,
 * <data>/teamsync/ holds this computer's device identity, the spaces it follows, and one state file per synced space.
 */
import { z } from 'zod'

export const FEATURE_ID = 'teamsync'

/** A version vector: how many versions each computer (device id) has written of one recording. */
export const VectorSchema = z.record(z.string().max(40), z.number().int().min(0))
export type Vector = z.infer<typeof VectorSchema>

export const ConflictSchema = z.object({
  /** The recording this is a conflicted copy of, and the synced space the conflict came from. */
  of: z.string().max(81),
  spaceId: z.string().max(41),
  /** The other computer whose version this is. */
  device: z.string().max(40),
  deviceName: z.string().max(80),
  /** The title the recording had there, without the marker. */
  title: z.string().max(300),
  at: z.string(),
  remoteVector: VectorSchema,
  remoteHash: z.string().max(64),
})
export type Conflict = z.infer<typeof ConflictSchema>

export const CopyOfSchema = z.object({
  relay: z.string().max(300),
  recordingId: z.string().max(81),
  shareId: z.string().max(80),
  owner: z.string().max(254).nullable(),
  title: z.string().max(300),
  copiedAt: z.string(),
})
export type CopyOf = z.infer<typeof CopyOfSchema>

export const LinkSchema = z.object({ teamsync: z.literal(1).default(1), conflict: ConflictSchema.optional(), copyOf: CopyOfSchema.optional() })
export type Link = z.infer<typeof LinkSchema>

export const DeviceSchema = z.object({ id: z.string().regex(/^d-[0-9a-f]{8}$/), name: z.string().max(80) })

/** Which team spaces on the relay this computer follows (absent id: followed) and when it last pulled the index. */
export const FollowSchema = z.object({
  unfollowed: z.array(z.string().max(41)).max(500).default([]),
  lastIndex: z.string().optional(),
  lastError: z.object({ at: z.string(), message: z.string().max(400) }).optional(),
  /** Hash of the space directory last pushed to the relay (owner or admin key). */
  directoryHash: z.string().optional(),
  /** Leavers whose relay recordings are still to be handed over (the relay was out of reach when the person was deleted). */
  pendingTransfers: z.array(z.object({ from: z.string().max(254), to: z.string().max(254) })).max(200).default([]),
})
export type Follow = z.infer<typeof FollowSchema>
