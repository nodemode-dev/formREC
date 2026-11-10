/**
 * Shared pieces of the recorder SDK tests: a real relay and a real FormRec app connected to it (relay-kit.ts), apps
 * registered through the app's own Settings route, JWT signing with node:crypto, and a recording uploader that sends
 * the demo's real WebM in chunks like the SDK does.
 */
import { createSign, generateKeyPairSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { connect, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'

export const DEMO_WEBM = path.resolve('demos/self-tour/video.webm')

export interface Rig { relay: TestRelay; app: TestApp; origin: string }

/** A relay and an app connected to it (the app holds the owner key). */
export async function rig(): Promise<Rig> {
  const relay = await startTestRelay()
  const app = await startTestApp()
  const joined = await connect(app, relay)
  if (joined.status !== 200) throw new Error(`connect failed: ${joined.text}`)
  return { relay, app, origin: relay.base }
}

export async function stopRig(r: Rig): Promise<void> {
  await stopTestApp(r.app)
  await r.relay.relay.close()
}

export interface Made { id: string; name: string; keys: { kid: string }[]; limits: { guestCount: number; guestSeconds: number } }

/** Register an SDK app through the app's Settings route; the route pushes it to the relay. */
export async function makeApp(r: Rig, body: Record<string, unknown>): Promise<{ app: Made; reply: Reply }> {
  const reply = await r.app.owner('/api/integrations/recsdk/apps', 'POST', { name: 'Test site', mode: 'standard', ...body })
  if (reply.status !== 201) throw new Error(`create failed: ${reply.text}`)
  return { app: reply.body.app as Made, reply }
}

export const sdkCall = (r: Rig, method: string, p: string, origin: string | undefined, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
  request(`${r.origin}${p}`, method, body, { ...(origin ? { Origin: origin } : {}), ...headers })

export async function session(r: Rig, appId: string, origin: string, extra: Record<string, unknown> = {}): Promise<Reply> {
  return sdkCall(r, 'POST', '/sdk/v1/session', origin, { appId, ...extra })
}

const b64 = (v: unknown): string => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

export interface Pair { publicKey: string; privateKey: string }

export function pair(alg: 'ES256' | 'RS256'): Pair {
  const keys = alg === 'ES256' ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
}

/** What a site's server does: sign a short token with its private key. */
export function sign(alg: 'ES256' | 'RS256', privateKey: string, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const head = b64({ alg, typ: 'JWT', ...header })
  const body = b64(claims)
  const sig = createSign('SHA256').update(`${head}.${body}`).sign(alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' } : privateKey)
  return `${head}.${body}.${sig.toString('base64url')}`
}

/** Upload the demo WebM as three chunks and complete; returns the complete reply. */
export async function uploadDemo(r: Rig, token: string, origin: string, meta: { kind?: string; durationMs?: number; title?: string } = {}): Promise<{ created: Reply; done?: Reply }> {
  const auth = { Authorization: `Bearer ${token}` }
  const created = await sdkCall(r, 'POST', '/sdk/v1/recordings', origin, { title: meta.title ?? 'Demo', kind: meta.kind ?? 'screen-camera', mimeType: 'video/webm' }, auth)
  if (created.status !== 201) return { created }
  const id = created.body.id as string
  const bytes = await readFile(DEMO_WEBM)
  const third = Math.ceil(bytes.length / 3)
  for (let n = 0; n < 3; n += 1) {
    const put = await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/${n}`, origin, bytes.subarray(n * third, (n + 1) * third), auth)
    if (put.status !== 200) throw new Error(`chunk ${n}: ${put.text}`)
  }
  const done = await sdkCall(r, 'POST', `/sdk/v1/recordings/${id}/complete`, origin, { durationMs: meta.durationMs ?? 20_000 }, auth)
  return { created, done }
}
