/**
 * Every call FormRec makes to another service goes through `send`: http(s) only (plain http only to this computer),
 * a deadline, a capped response, no redirects followed (a webhook must not bounce a signed body somewhere else), and
 * an error message that never repeats the token or the webhook link.
 */
import { lanUrl, outgoingUrl } from './connections.js'

export const OUTGOING_TIMEOUT_MS = 15_000
const MAX_RESPONSE = 256 * 1024

export interface Outgoing {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH'
  headers?: Record<string, string>
  json?: unknown
  body?: string
  /** A multipart form (a file upload); sent as is, with the boundary header fetch makes. */
  form?: FormData
  timeoutMs?: number
  /** A self-hosted service the person runs (form.md): plain http is allowed to this computer and the local network too. */
  lan?: boolean
}

export interface Reply {
  status: number
  ok: boolean
  text: string
  json: unknown
}

export class OutgoingError extends Error {
  constructor(message: string, readonly status?: number, readonly retryable = false) {
    super(message)
  }
}

export async function send(call: Outgoing): Promise<Reply> {
  if (call.lan ? !lanUrl(call.url) : !outgoingUrl(call.url)) throw new OutgoingError(call.lan ? 'refused: the address must be https, or http on this computer or the local network' : 'refused: the link must be https (http only to this computer)')
  const headers: Record<string, string> = { 'User-Agent': 'FormRec', ...call.headers }
  let body: string | FormData | undefined = call.form ?? call.body
  if (call.json !== undefined) {
    body = JSON.stringify(call.json)
    headers['Content-Type'] ??= 'application/json'
  }
  let res: Response
  try {
    res = await fetch(call.url, { method: call.method ?? (body === undefined ? 'GET' : 'POST'), headers, body, redirect: 'manual', signal: AbortSignal.timeout(call.timeoutMs ?? OUTGOING_TIMEOUT_MS) })
  } catch (error) {
    const name = (error as Error).name
    throw new OutgoingError(name === 'TimeoutError' ? `no answer from ${host(call.url)} in time` : `could not reach ${host(call.url)}`, undefined, true)
  }
  const raw = new Uint8Array(await res.arrayBuffer().catch(() => new ArrayBuffer(0))).slice(0, MAX_RESPONSE)
  const text = new TextDecoder().decode(raw)
  let json: unknown
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, text, json }
}

/** send, then turn anything but a 2xx into an error naming the service and the status (and a short reason). */
export async function sendOk(what: string, call: Outgoing): Promise<Reply> {
  const reply = await send(call)
  if (!reply.ok) {
    const reason = reason_(reply)
    throw new OutgoingError(`${what} answered ${reply.status}${reason ? `: ${reason}` : ''}`, reply.status, reply.status >= 500 || reply.status === 429)
  }
  return reply
}

function reason_(reply: Reply): string {
  const j = reply.json as Record<string, unknown> | undefined
  const nested = j && typeof j['error'] === 'object' && j['error'] !== null ? (j['error'] as Record<string, unknown>)['message'] : undefined
  const pick = j && (j['message'] ?? nested ?? j['error'] ?? (Array.isArray(j['errorMessages']) ? (j['errorMessages'] as unknown[])[0] : undefined) ?? (Array.isArray(j['errors']) ? JSON.stringify(j['errors']) : undefined))
  const text = typeof pick === 'string' ? pick : reply.text
  return text.replace(/\s+/g, ' ').slice(0, 200)
}

export function host(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'the service'
  }
}
