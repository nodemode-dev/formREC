/**
 * What the relay feature keeps on this computer, all private (0600 files in a 0700 folder): the install's Ed25519 key
 * (<data>/relay/key.json), the connection and sync state (connection.json), the list of published recordings
 * (published.json, so a recording sent to the Trash can still be unpublished) and, per recording, relay.json next to
 * recording.json with the hashes sent last and what engage data the relay has seen. The MCP process reads the same
 * files, so it answers the same links (origin.ts).
 */
import { rm } from 'node:fs/promises'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { featureDir, readFeatureJson, readSidecar, removeSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import type { KeyPair } from '../../relay/sign.js'

export const FEATURE_ID = 'relay'

export const ConnectionSchema = z.object({
  url: z.string().max(300),
  keyId: z.string(),
  relayId: z.string(),
  name: z.string().max(80),
  /** The owner key pushes the workspace and the apps' settings and hears everything; others hear their own recordings. */
  owner: z.boolean().default(false),
  connectedAt: z.string(),
  cursor: z.string().default('c0'),
  lastSync: z.string().optional(),
  lastError: z.object({ at: z.string(), message: z.string().max(400) }).optional(),
  workspaceHash: z.string().optional(),
  requestsHash: z.string().optional(),
  /** People and join requests made on the relay (accepted invitations, domain joins) this computer already took in. */
  ackedPeople: z.array(z.string().max(254)).max(5000).default([]),
  /** The SCIM revision of the relay this computer has applied (sync.ts); the owner's push acknowledges it (`scimAck`). */
  scimRev: z.number().int().min(0).default(0),
  /** Hash of the recorder SDK apps last pushed (src/features/integrations/recsdk.ts). */
  sdkHash: z.string().optional(),
  /** Changes already applied that are not idempotent by themselves (a call to action click), newest last. */
  applied: z.array(z.string()).max(5000).default([]),
})
export type Connection = z.infer<typeof ConnectionSchema>

const KeyFileSchema = z.object({ publicKey: z.string(), privateKey: z.string() })

export const PublishedSchema = z.object({
  items: z.record(z.string(), z.object({ shareId: z.string(), title: z.string().max(300), publishedAt: z.string(), url: z.string() })).default({}),
})
export type Published = z.infer<typeof PublishedSchema>

const SnapshotSchema = z.object({ comments: z.record(z.string(), z.string()).default({}), reactions: z.array(z.string()).default([]), follows: z.record(z.string(), z.string()).default({}) })

export const SidecarSchema = z.object({
  relay: z.literal(1).default(1),
  /** The relay this was published to, and the share id it answers at. */
  url: z.string(),
  shareId: z.string(),
  publishedAt: z.string(),
  /** Files as sent: plain hash, with the size and mtime the hash was taken at (so a stat is enough to know it changed). */
  files: z.record(z.string(), z.object({ sha256: z.string(), size: z.number(), mtimeMs: z.number() })).default({}),
  /** What the relay has of this recording's comments, reactions and follows (merge.ts Snapshot). */
  sent: SnapshotSchema.default({ comments: {}, reactions: [], follows: {} }),
})
export type Sidecar = z.infer<typeof SidecarSchema>

export const readConnection = (dataDir: string): Promise<Connection | undefined> => readFeatureJson(dataDir, FEATURE_ID, 'connection', ConnectionSchema).catch(() => undefined)
export const writeConnection = (dataDir: string, value: Connection): Promise<Connection> => writeFeatureJson(dataDir, FEATURE_ID, 'connection', ConnectionSchema, value)

export async function readKeys(dataDir: string): Promise<KeyPair | undefined> {
  return readFeatureJson(dataDir, FEATURE_ID, 'key', KeyFileSchema).catch(() => undefined)
}

export const writeKeys = (dataDir: string, keys: KeyPair): Promise<KeyPair> => writeFeatureJson(dataDir, FEATURE_ID, 'key', KeyFileSchema, keys)

export async function forgetConnection(dataDir: string): Promise<void> {
  const base = await featureDir(dataDir, FEATURE_ID)
  await rm(`${base}/connection.json`, { force: true })
  await rm(`${base}/key.json`, { force: true })
}

export async function readPublished(dataDir: string): Promise<Published> {
  return (await readFeatureJson(dataDir, FEATURE_ID, 'published', PublishedSchema).catch(() => undefined)) ?? { items: {} }
}

export const writePublished = (dataDir: string, value: Published): Promise<Published> => writeFeatureJson(dataDir, FEATURE_ID, 'published', PublishedSchema, value)

export async function readRelayJson(library: Library, id: string): Promise<Sidecar | undefined> {
  return readSidecar(library, id, FEATURE_ID, SidecarSchema).catch(() => undefined)
}

export const writeRelayJson = (library: Library, id: string, value: Sidecar): Promise<Sidecar> => writeSidecar(library, id, FEATURE_ID, SidecarSchema, value)
export const removeRelayJson = (library: Library, id: string): Promise<void> => removeSidecar(library, id, FEATURE_ID)
