/**
 * The hosted recorder SDK's apps on this computer (R1-55, R4-81): the owner registers an app (a public app id, the
 * origins allowed to use it, Standard or Custom UI mode, optional public keys for signed tokens, optional guest limits)
 * and this computer pushes the list to the relay, which enforces it (src/relay/recsdk, docs/recorder-sdk.md). The
 * computer is the source of truth; the list lives in <data>/integrations/recsdk.json (0600). Not the LAN pairing SDK
 * (sdk.ts, formrec-sdk.js on port 8774): that one records into this computer without a relay.
 *   GET    /api/integrations/recsdk                        the apps (keys without private parts), the relay, and whether it has them
 *   POST   /api/integrations/recsdk/apps                   { name, origins, mode, auth, guestCount, guestSeconds } register an app
 *   PUT    /api/integrations/recsdk/apps/:id               change an app's name, origins, mode, auth or limits
 *   DELETE /api/integrations/recsdk/apps/:id               remove an app
 *   POST   /api/integrations/recsdk/apps/:id/keys          { publicKey? } add a public key; without one a P-256 pair is made and the private key shown once
 *   DELETE /api/integrations/recsdk/apps/:id/keys/:kid     remove a key
 *   POST   /api/integrations/recsdk/push                   send the list to the relay now
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { AppsFileSchema, APP_ID, keyAlg, MODES, normalizeOrigin, SdkAppSchema, type PublicKey, type SdkApp } from '../../relay/recsdk/model.js'
import { readJsonBody } from '../../server/files.js'
import { clientFor } from '../relay/publish.js'
import { readConnection, writeConnection } from '../relay/state.js'
import type { RelayClient } from '../relay/client.js'
import type { Connection } from '../relay/state.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID } from './connections.js'

const FILE = 'recsdk'

export async function readSdkApps(dataDir: string): Promise<SdkApp[]> {
  return (await readFeatureJson(dataDir, FEATURE_ID, FILE, AppsFileSchema).catch(() => undefined))?.apps ?? []
}

const writeApps = (dataDir: string, apps: SdkApp[]): Promise<unknown> => writeFeatureJson(dataDir, FEATURE_ID, FILE, AppsFileSchema, { apps })

export class RecSdkInputError extends Error {}

const Fields = z.object({
  name: z.string().trim().min(1).max(80),
  origins: z.array(z.string().max(200)).max(20),
  mode: z.enum(MODES),
  auth: z.enum(['public', 'keypair']),
  guestCount: z.number().int().min(0).max(100_000),
  guestSeconds: z.number().int().min(0).max(86_400),
})

function origins(list: readonly string[]): string[] {
  const out = list.map((o) => {
    const n = normalizeOrigin(o)
    if (!n) throw new RecSdkInputError(`${o} is not an origin like https://app.example.com (scheme, host and port only)`)
    return n
  })
  return [...new Set(out)]
}

export async function createSdkApp(dataDir: string, input: Partial<z.infer<typeof Fields>> & { name: string }, now: Date): Promise<SdkApp> {
  const f = Fields.partial().extend({ name: Fields.shape.name }).parse(input)
  const app = SdkAppSchema.parse({
    id: `frapp_${randomBytes(16).toString('base64url')}`,
    name: f.name,
    origins: origins(f.origins ?? []),
    mode: f.mode ?? 'standard',
    auth: 'public',
    keys: [],
    limits: { guestCount: f.guestCount ?? 0, guestSeconds: f.guestSeconds ?? 0 },
    created: now.toISOString(),
  })
  await writeApps(dataDir, [...(await readSdkApps(dataDir)), app])
  return app
}

export async function updateSdkApp(dataDir: string, id: string, patch: Partial<z.infer<typeof Fields>>): Promise<SdkApp> {
  const f = Fields.partial().parse(patch)
  const apps = await readSdkApps(dataDir)
  const old = apps.find((a) => a.id === id)
  if (!old) throw new RecSdkInputError('no such SDK app')
  const next = SdkAppSchema.safeParse({
    ...old,
    name: f.name ?? old.name,
    origins: f.origins ? origins(f.origins) : old.origins,
    mode: f.mode ?? old.mode,
    auth: f.auth ?? old.auth,
    limits: { guestCount: f.guestCount ?? old.limits.guestCount, guestSeconds: f.guestSeconds ?? old.limits.guestSeconds },
  })
  if (!next.success) throw new RecSdkInputError(next.error.issues[0]?.message ?? 'not a valid app')
  await writeApps(dataDir, apps.map((a) => (a.id === id ? next.data : a)))
  return next.data
}

export async function removeSdkApp(dataDir: string, id: string): Promise<boolean> {
  const apps = await readSdkApps(dataDir)
  await writeApps(dataDir, apps.filter((a) => a.id !== id))
  return apps.some((a) => a.id === id)
}

/** Add a public key (PEM), or make a P-256 pair: the private half is returned once and never kept here. */
export async function addSdkKey(dataDir: string, id: string, publicKey: string | undefined, now: Date): Promise<{ key: PublicKey; privateKey?: string }> {
  const apps = await readSdkApps(dataDir)
  const app = apps.find((a) => a.id === id)
  if (!app) throw new RecSdkInputError('no such SDK app')
  if (app.keys.length >= 5) throw new RecSdkInputError('an app holds at most five keys; remove one first')
  let pem = publicKey?.trim()
  let privateKey: string | undefined
  if (!pem) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim()
    privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  }
  const alg = keyAlg(pem)
  if (!alg) throw new RecSdkInputError('the key must be an RSA (2048 bits or more) or P-256 public key in PEM form (BEGIN PUBLIC KEY)')
  if (app.keys.some((k) => k.pem === pem)) throw new RecSdkInputError('this key is already registered')
  const key: PublicKey = { kid: `k-${randomBytes(4).toString('hex')}`, alg, pem, created: now.toISOString() }
  await writeApps(dataDir, apps.map((a) => (a.id === id ? { ...a, keys: [...a.keys, key] } : a)))
  return { key, privateKey }
}

export async function removeSdkKey(dataDir: string, id: string, kid: string): Promise<boolean> {
  const apps = await readSdkApps(dataDir)
  const app = apps.find((a) => a.id === id)
  if (!app?.keys.some((k) => k.kid === kid)) return false
  const keys = app.keys.filter((k) => k.kid !== kid)
  if (app.auth === 'keypair' && keys.length === 0) throw new RecSdkInputError('this app needs a signed token; switch it to public ids before removing its last key')
  await writeApps(dataDir, apps.map((a) => (a.id === id ? { ...a, keys } : a)))
  return true
}

const hashOf = (apps: SdkApp[]): string => createHash('sha256').update(JSON.stringify(apps)).digest('hex')

/** Send the list to the relay when it changed (the owner key only); returns the connection with the new hash. */
export async function syncSdkApps(dataDir: string, client: RelayClient, conn: Connection): Promise<Connection> {
  const apps = await readSdkApps(dataDir)
  const hash = hashOf(apps)
  if (hash === conn.sdkHash) return conn
  if (apps.length === 0 && conn.sdkHash === undefined) return conn
  await client.json('PUT', '/relay-api/sdk/apps', { apps })
  return { ...conn, sdkHash: hash }
}

export interface RecSdkState {
  apps: SdkApp[]
  relay: { connected: boolean; owner: boolean; url?: string; synced: boolean }
}

export async function recSdkState(dataDir: string): Promise<RecSdkState> {
  const apps = await readSdkApps(dataDir)
  const conn = await readConnection(dataDir)
  return { apps, relay: { connected: Boolean(conn), owner: conn?.owner === true, url: conn?.url, synced: conn ? (conn.sdkHash ?? hashOf([])) === hashOf(apps) : false } }
}

/** What an agent is told: the apps with their keys' ids only, and the script address. */
export async function recSdkReport(dataDir: string): Promise<unknown> {
  const { apps, relay } = await recSdkState(dataDir)
  return {
    relay: relay.url ?? null,
    script: relay.url ? `${relay.url}/sdk/formrec-record-sdk.js` : null,
    note: relay.connected ? (relay.owner ? undefined : 'This computer is enrolled with a non-owner key, so it cannot register apps on the relay.') : 'Connect a relay (Settings, Relay) to use the hosted recorder SDK.',
    apps: apps.map((a) => ({ id: a.id, name: a.name, mode: a.mode, auth: a.auth, origins: a.origins, keys: a.keys.map((k) => ({ kid: k.kid, alg: k.alg })), limits: a.limits })),
  }
}

function send(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

export interface RecSdkRouteContext {
  dataDir: string
  now(): Date
  fetch?: typeof fetch
}

/** Push now; failures are reported, never thrown (the list is saved either way and goes with the next sync). */
async function pushNow(ctx: RecSdkRouteContext): Promise<{ pushed: boolean; error?: string }> {
  const conn = await readConnection(ctx.dataDir)
  if (!conn) return { pushed: false }
  if (!conn.owner) return { pushed: false, error: 'this computer is not the relay owner, so it cannot register SDK apps' }
  try {
    const { client } = await clientFor(ctx)
    const next = await syncSdkApps(ctx.dataDir, client, (await readConnection(ctx.dataDir)) ?? conn)
    await writeConnection(ctx.dataDir, next)
    return { pushed: true }
  } catch (error) {
    return { pushed: false, error: (error as Error).message }
  }
}

/** The route handler: `rest` is the path after /api/integrations/recsdk. */
export async function recsdkRoute(ctx: RecSdkRouteContext, req: IncomingMessage, res: ServerResponse, rest: string[]): Promise<boolean> {
  const method = req.method ?? 'GET'
  const body = async <T>(schema: z.ZodType<T>): Promise<T> => schema.parse(await readJsonBody(req, 64 * 1024).catch(() => ({})))
  const [a, id, b, kid] = rest
  try {
    if (!a && method === 'GET') return send(res, 200, await recSdkState(ctx.dataDir))
    if (a === 'push' && !id && method === 'POST') return send(res, 200, { ...(await pushNow(ctx)), ...(await recSdkState(ctx.dataDir)) })
    if (a !== 'apps') return false
    if (!id && method === 'POST') {
      const app = await createSdkApp(ctx.dataDir, await body(Fields.partial().extend({ name: Fields.shape.name })), ctx.now())
      return send(res, 201, { app, push: await pushNow(ctx), ...(await recSdkState(ctx.dataDir)) })
    }
    if (!id || !APP_ID.test(id)) return false
    if (!b && method === 'PUT') {
      const app = await updateSdkApp(ctx.dataDir, id, await body(Fields.partial()))
      return send(res, 200, { app, push: await pushNow(ctx), ...(await recSdkState(ctx.dataDir)) })
    }
    if (!b && method === 'DELETE') {
      const removed = await removeSdkApp(ctx.dataDir, id)
      return send(res, removed ? 200 : 404, { removed, push: await pushNow(ctx), ...(await recSdkState(ctx.dataDir)) })
    }
    if (b === 'keys' && !kid && method === 'POST') {
      const input = await body(z.object({ publicKey: z.string().max(4000).optional() }))
      const made = await addSdkKey(ctx.dataDir, id, input.publicKey, ctx.now())
      return send(res, 201, { key: { kid: made.key.kid, alg: made.key.alg, created: made.key.created }, privateKey: made.privateKey, push: await pushNow(ctx), ...(await recSdkState(ctx.dataDir)) })
    }
    if (b === 'keys' && kid && method === 'DELETE') {
      const removed = await removeSdkKey(ctx.dataDir, id, kid)
      return send(res, removed ? 200 : 404, { removed, push: await pushNow(ctx), ...(await recSdkState(ctx.dataDir)) })
    }
    return false
  } catch (error) {
    if (error instanceof z.ZodError) return send(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ') })
    if (error instanceof RecSdkInputError) return send(res, 400, { error: error.message })
    throw error
  }
}
