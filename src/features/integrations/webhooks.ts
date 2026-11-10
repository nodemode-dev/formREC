/**
 * Outgoing webhooks: FormRec's answer to a Zapier, Make or n8n app. Each webhook the person adds gets the events it
 * asked for (saved, shared, viewed, commented) as a signed JSON POST:
 *
 *   X-FormRec-Event: saved
 *   X-FormRec-Delivery: <random id, the same on every retry>
 *   X-FormRec-Timestamp: <unix seconds>
 *   X-FormRec-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>" with the webhook's secret>
 *
 * A delivery that fails to connect, times out, or gets a 5xx or 429 is retried after each of RETRY_DELAYS_MS (four
 * tries in all); a 4xx other than 429 is not. The last deliveries are kept in <data>/integrations/deliveries.json.
 * `saved` comes from the library; other features announce `shared`, `viewed` and `commented` with `announce` here, or
 * their clients post them to the integrations events route.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID, readConnections, recordTest, type Webhook, type WebhookEvent } from './connections.js'
import { send } from './outgoing.js'

export const RETRY_DELAYS_MS = [1000, 5000, 30000]

export function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

/** What a receiver runs (also in docs/integrations.md): recompute and compare in constant time, and reject old stamps. */
export function verify(secret: string, timestamp: string, body: string, signature: string, nowS = Math.floor(Date.now() / 1000), toleranceS = 300): boolean {
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(nowS - ts) > toleranceS) return false
  const want = Buffer.from(sign(secret, timestamp, body))
  const got = Buffer.from(signature)
  return want.length === got.length && timingSafeEqual(want, got)
}

const DeliverySchema = z.object({
  id: z.string(), webhook: z.string(), event: z.string(), at: z.string(),
  attempts: z.number().int(), ok: z.boolean(), status: z.number().int().optional(), detail: z.string().max(300),
})
const DeliveriesSchema = z.object({ deliveries: z.array(DeliverySchema) })
export type Delivery = z.infer<typeof DeliverySchema>

export interface DeliverOptions {
  delays?: number[]
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.())

/** One delivery with its retries. Never throws: the result says what happened. */
export async function deliver(hook: Webhook, event: WebhookEvent, data: Record<string, unknown>, opts: DeliverOptions = {}): Promise<Delivery> {
  const now = opts.now ?? (() => new Date())
  const delays = opts.delays ?? RETRY_DELAYS_MS
  const sleep = opts.sleep ?? realSleep
  const id = randomBytes(8).toString('hex')
  const body = JSON.stringify({ event, delivery: id, at: now().toISOString(), webhook: hook.id, data })
  let attempts = 0
  let status: number | undefined
  let detail = ''
  for (;;) {
    attempts++
    const timestamp = String(Math.floor(now().getTime() / 1000))
    let retryable = false
    try {
      const reply = await send({
        url: hook.url,
        body,
        timeoutMs: 10_000,
        headers: { 'Content-Type': 'application/json', 'X-FormRec-Event': event, 'X-FormRec-Delivery': id, 'X-FormRec-Timestamp': timestamp, 'X-FormRec-Signature': sign(hook.secret, timestamp, body) },
      })
      status = reply.status
      if (reply.ok) return { id, webhook: hook.id, event, at: now().toISOString(), attempts, ok: true, status, detail: `delivered (${status})` }
      retryable = reply.status >= 500 || reply.status === 429
      detail = `answered ${reply.status}`
    } catch (error) {
      retryable = true
      status = undefined
      detail = (error as Error).message
    }
    const wait = delays[attempts - 1]
    if (!retryable || wait === undefined) return { id, webhook: hook.id, event, at: now().toISOString(), attempts, ok: false, status, detail: detail.slice(0, 300) }
    await sleep(wait)
  }
}

let logQueue: Promise<unknown> = Promise.resolve()

export async function readDeliveries(dataDir: string): Promise<Delivery[]> {
  return (await readFeatureJson(dataDir, FEATURE_ID, 'deliveries', DeliveriesSchema))?.deliveries ?? []
}

function logDelivery(dataDir: string, d: Delivery): Promise<unknown> {
  logQueue = logQueue.then(async () => {
    const before = await readDeliveries(dataDir).catch(() => [])
    await writeFeatureJson(dataDir, FEATURE_ID, 'deliveries', DeliveriesSchema, { deliveries: [d, ...before].slice(0, 50) })
  }).catch(() => undefined)
  return logQueue
}

/** Send an event to every webhook that wants it; resolves when all deliveries (and their retries) are done. */
export async function dispatch(dataDir: string, event: WebhookEvent, data: Record<string, unknown>, opts: DeliverOptions = {}): Promise<Delivery[]> {
  const c = await readConnections(dataDir)
  const hooks = c.webhooks.filter((w) => w.events.includes(event))
  const results = await Promise.all(hooks.map(async (h) => {
    const d = await deliver(h, event, data, opts)
    await logDelivery(dataDir, d)
    return d
  }))
  return results
}

/** A test delivery to one webhook (the Settings button and formrec_webhook_test), recorded as its last test. */
export async function testWebhook(dataDir: string, id: string, opts: DeliverOptions = {}): Promise<Delivery> {
  const c = await readConnections(dataDir)
  const hook = c.webhooks.find((w) => w.id === id)
  if (!hook) throw new Error(`no webhook ${id}`)
  const d = await deliver(hook, 'test', { message: 'A test from FormRec. Your receiver got a signed delivery.' }, { delays: [], ...opts })
  await logDelivery(dataDir, d)
  await recordTest(dataDir, hook.id, d.ok, d.detail)
  return d
}

/** Set by the running app (index.ts start) so other features can announce events without knowing about webhooks. */
let sink: ((event: WebhookEvent, data: Record<string, unknown>) => void) | undefined

export function setSink(next: typeof sink): void {
  sink = next
}

/** For other features: `announce('shared', { recording: id, link })`. Does nothing when the app is not running. */
export function announce(event: Exclude<WebhookEvent, 'test'>, data: Record<string, unknown>): void {
  try {
    sink?.(event, data)
  } catch {
    // a listener must never fail its caller
  }
}
