/**
 * Live destinations: where a take can be streamed (an RTMP or RTMPS ingest URL and a stream key), kept in
 * <data>/live/destinations.json (0600, in a 0700 folder). Keys are write-only: every read that leaves this module
 * (the routes, the MCP tools, the status) goes through `masked`, and `redact` removes a key and its URL from any text
 * (an FFmpeg error line, a log) before it is shown.
 */
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'

const ID = 'live'
const FILE = 'destinations'

const INGEST = z.string().trim().min(8).max(500).refine((v) => {
  if (/[\s\u0000-\u001f]/.test(v)) return false
  try {
    const u = new URL(v)
    return (u.protocol === 'rtmp:' || u.protocol === 'rtmps:') && u.hostname !== '' && u.username === '' && u.password === ''
  } catch {
    return false
  }
}, { message: 'the ingest address must be an rtmp:// or rtmps:// URL, such as rtmps://a.rtmps.youtube.com:443/live2' })

const KEY = z.string().min(1).max(500).refine((v) => !/[\s\u0000-\u001f]/.test(v), { message: 'a stream key has no spaces' })

export const DestinationSchema = z.object({
  id: z.string().regex(/^d-[a-f0-9]{8}$/),
  name: z.string().trim().min(1).max(60),
  url: INGEST,
  key: KEY,
  enabled: z.boolean(),
}).strict()
export type Destination = z.infer<typeof DestinationSchema>

const FileSchema = z.object({ destinations: z.array(DestinationSchema).max(8) }).strict()

/** What a person sends to add or change a destination; a change without a key keeps the saved key. */
export const DestinationInputSchema = z.object({
  id: z.string().regex(/^d-[a-f0-9]{8}$/).optional(),
  name: z.string().trim().min(1).max(60),
  url: INGEST,
  key: KEY.optional(),
  enabled: z.boolean().default(true),
}).strict()
export type DestinationInput = z.input<typeof DestinationInputSchema>

/** A destination as it may be shown: no key, and the address without a query (some ingests carry a token there). */
export interface MaskedDestination { id: string; name: string; url: string; enabled: boolean; keySet: true }

export class DestinationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function masked(d: Destination): MaskedDestination {
  const u = new URL(d.url)
  return { id: d.id, name: d.name, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`, enabled: d.enabled, keySet: true }
}

/** The address FFmpeg publishes to: the ingest address and the key as the last path segment. */
export function publishUrl(d: Pick<Destination, 'url' | 'key'>): string {
  const u = new URL(d.url)
  const base = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
  // The key goes in as typed: some services (Facebook) put a query in it.
  return `${base}/${d.key}${u.search}`
}

/** Text with every key and publish address of the given destinations removed. */
export function redact(text: string, destinations: readonly Pick<Destination, 'url' | 'key'>[]): string {
  let out = text
  for (const d of destinations) {
    // Longest first, so the address goes before the key inside it.
    const secrets: [string, string][] = [[publishUrl(d), '[destination]'], [d.url, '[destination]'], [d.key, '[key]'], [encodeURIComponent(d.key), '[key]']]
    for (const [secret, label] of secrets.sort((a, b) => b[0].length - a[0].length)) {
      if (secret.length >= 3) out = out.split(secret).join(label)
    }
  }
  return out
}

export async function readDestinations(dataDir: string): Promise<Destination[]> {
  return (await readFeatureJson(dataDir, ID, FILE, FileSchema))?.destinations ?? []
}

async function save(dataDir: string, destinations: Destination[]): Promise<Destination[]> {
  return (await writeFeatureJson(dataDir, ID, FILE, FileSchema, { destinations })).destinations
}

/** One change at a time: the file is read, changed and written whole. */
let tail: Promise<unknown> = Promise.resolve()
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.catch(() => undefined).then(work)
  tail = run.catch(() => undefined)
  return run
}

/** Add a destination (a key is required) or change one (a missing key keeps the saved one). */
export function upsertDestination(dataDir: string, input: DestinationInput): Promise<MaskedDestination> {
  return serial(async () => {
    const parsed = DestinationInputSchema.parse(input)
    const all = await readDestinations(dataDir)
    const old = parsed.id ? all.find((d) => d.id === parsed.id) : undefined
    if (parsed.id && !old) throw new DestinationError(404, `no destination ${parsed.id}`)
    const key = parsed.key ?? old?.key
    if (!key) throw new DestinationError(400, 'a stream key is needed for a new destination')
    const next: Destination = { id: old?.id ?? `d-${randomBytes(4).toString('hex')}`, name: parsed.name, url: parsed.url, key, enabled: parsed.enabled }
    if (!old && all.length >= 8) throw new DestinationError(409, 'at most 8 destinations')
    await save(dataDir, old ? all.map((d) => (d.id === old.id ? next : d)) : [...all, next])
    return masked(next)
  })
}

export function removeDestination(dataDir: string, id: string): Promise<boolean> {
  return serial(async () => {
    const all = await readDestinations(dataDir)
    if (!all.some((d) => d.id === id)) return false
    await save(dataDir, all.filter((d) => d.id !== id))
    return true
  })
}
