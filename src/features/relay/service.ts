/**
 * The relay feature's operations, shared by its loopback routes and its MCP tools: connect with an enrollment code,
 * status, disconnect, and a recording's relay state. Nothing here knows about HTTP.
 */
import { generateKeys } from '../../relay/sign.js'
import { getShare } from '../share/store.js'
import { normalizeRelayUrl, RelayClient, RelayHttpError } from './client.js'
import { clientFor, unpublishRecording, type RelayEnv } from './publish.js'
import { forgetConnection, readConnection, readPublished, readRelayJson, removeRelayJson, writeConnection, writeKeys, writePublished } from './state.js'

export interface RelayStatus {
  connected: boolean
  url?: string
  name?: string
  keyId?: string
  relayId?: string
  owner?: boolean
  connectedAt?: string
  lastSync?: string
  lastError?: { at: string; message: string }
  syncing: boolean
  published: { recordingId: string; title: string; shareId: string; link: string; publishedAt: string }[]
}

export async function relayStatus(env: Pick<RelayEnv, 'dataDir'>, syncing = false): Promise<RelayStatus> {
  const conn = await readConnection(env.dataDir)
  const { items } = await readPublished(env.dataDir)
  const published = Object.entries(items)
    .map(([recordingId, p]) => ({ recordingId, title: p.title, shareId: p.shareId, link: p.url, publishedAt: p.publishedAt }))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  if (!conn) return { connected: false, syncing, published }
  return { connected: true, url: conn.url, name: conn.name, keyId: conn.keyId, relayId: conn.relayId, owner: conn.owner, connectedAt: conn.connectedAt, lastSync: conn.lastSync, lastError: conn.lastError, syncing, published }
}

/** Enroll this install at a relay with the code it printed; the private key stays here (<data>/relay/key.json, 0600). */
export async function connectRelay(env: Pick<RelayEnv, 'dataDir' | 'now' | 'fetch'>, input: { url: string; code: string; name?: string }): Promise<RelayStatus> {
  const url = normalizeRelayUrl(input.url)
  const keys = generateKeys()
  const anonymous = new RelayClient(url, undefined, env.now, env.fetch)
  const name = (input.name ?? '').trim().slice(0, 80) || 'FormREC'
  const out = await anonymous.json<{ keyId: string; relayId: string; owner?: boolean }>('POST', '/relay-api/enroll', { code: input.code.trim(), publicKey: keys.publicKey, name })
  await writeKeys(env.dataDir, keys)
  await writeConnection(env.dataDir, { url, keyId: out.keyId, relayId: out.relayId, name, owner: out.owner === true, connectedAt: env.now().toISOString(), cursor: 'c0', ackedPeople: [], scimRev: 0, applied: [] })
  return relayStatus(env)
}

/** Forget the relay here. With unpublish, each published recording is first taken down from the relay. */
export async function disconnectRelay(env: RelayEnv, unpublish: boolean): Promise<{ unpublished: string[]; failed: string[] }> {
  const unpublished: string[] = []
  const failed: string[] = []
  const { items } = await readPublished(env.dataDir)
  for (const id of Object.keys(items)) {
    if (unpublish) {
      try {
        await unpublishRecording(env, id)
        unpublished.push(id)
        continue
      } catch {
        failed.push(id)
      }
    }
  }
  for (const id of Object.keys(items)) await removeRelayJson(env.library, id).catch(() => undefined)
  await writePublished(env.dataDir, { items: {} })
  await forgetConnection(env.dataDir)
  return { unpublished, failed }
}

/** One recording's place on the relay: its public link and the codes people wait for. */
export async function recordingRelay(env: RelayEnv, recordingId: string): Promise<{ connected: boolean; published: boolean; link?: string; publishedAt?: string; shared: boolean; codes: { email: string; code: string; expiresAt: string }[] }> {
  const conn = await readConnection(env.dataDir)
  const share = await getShare(env.library, recordingId).catch(() => undefined)
  const side = await readRelayJson(env.library, recordingId)
  const published = Boolean(conn && side && share && side.shareId === share.shareId)
  let codes: { email: string; code: string; expiresAt: string }[] = []
  if (published && share?.privacy === 'people') {
    try {
      const { client } = await clientFor(env)
      codes = (await client.json<{ codes: typeof codes }>('GET', `/relay-api/recordings/${encodeURIComponent(recordingId)}/codes`)).codes
    } catch (error) {
      if (!(error instanceof RelayHttpError)) throw error
    }
  }
  return { connected: Boolean(conn), published, shared: Boolean(share), link: published ? `${side!.url}/v/${side!.shareId}` : undefined, publishedAt: published ? side!.publishedAt : undefined, codes }
}
