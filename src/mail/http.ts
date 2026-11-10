/**
 * The HTTP calls mail makes (Google's and Microsoft's OAuth and send APIs): https only (plain http only to this
 * computer, which is how tests reach their fake servers), no redirects followed, a deadline, a capped answer, and
 * errors that name the service and the status but never repeat a token or a body we sent.
 *
 * The base URLs are the vendors' own; the environment variables below replace them for tests and for a private proxy:
 *   FORMREC_MAIL_GOOGLE_AUTH   https://accounts.google.com/o/oauth2/v2/auth
 *   FORMREC_MAIL_GOOGLE_TOKEN  https://oauth2.googleapis.com/token
 *   FORMREC_MAIL_GMAIL_API     https://gmail.googleapis.com
 *   FORMREC_MAIL_MS_LOGIN      https://login.microsoftonline.com
 *   FORMREC_MAIL_GRAPH_API     https://graph.microsoft.com
 */
export interface Endpoints {
  googleAuth: string
  googleToken: string
  gmailApi: string
  msLogin: string
  graphApi: string
}

export function endpoints(env: NodeJS.ProcessEnv = process.env): Endpoints {
  const pick = (name: string, fallback: string) => (env[name] || fallback).replace(/\/+$/, '')
  return {
    googleAuth: pick('FORMREC_MAIL_GOOGLE_AUTH', 'https://accounts.google.com/o/oauth2/v2/auth'),
    googleToken: pick('FORMREC_MAIL_GOOGLE_TOKEN', 'https://oauth2.googleapis.com/token'),
    gmailApi: pick('FORMREC_MAIL_GMAIL_API', 'https://gmail.googleapis.com'),
    msLogin: pick('FORMREC_MAIL_MS_LOGIN', 'https://login.microsoftonline.com'),
    graphApi: pick('FORMREC_MAIL_GRAPH_API', 'https://graph.microsoft.com'),
  }
}

export class MailHttpError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

function allowed(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.username || u.password) return false
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
  } catch {
    return false
  }
}

export interface HttpReply {
  status: number
  json: Record<string, unknown> | undefined
}

export async function httpCall(what: string, url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<HttpReply> {
  if (!allowed(url)) throw new MailHttpError(`${what}: refused, the address must be https`)
  let res: Response
  try {
    res = await fetch(url, { method: init.method ?? 'POST', headers: { 'User-Agent': 'FormRec', ...init.headers }, body: init.body, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    throw new MailHttpError(`${what}: ${(error as Error).name === 'TimeoutError' ? 'no answer in time' : 'could not connect'}`)
  }
  const text = new TextDecoder().decode(new Uint8Array(await res.arrayBuffer().catch(() => new ArrayBuffer(0))).slice(0, 256 * 1024))
  let json: Record<string, unknown> | undefined
  try {
    const parsed: unknown = text ? JSON.parse(text) : undefined
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}

/** The vendor's own words for what went wrong, from the two shapes they use ({error:{message}} and {error, error_description}). */
export function reasonOf(json: Record<string, unknown> | undefined): string {
  const e = json?.['error']
  if (typeof e === 'string') return typeof json?.['error_description'] === 'string' ? `${e}: ${json['error_description'] as string}`.slice(0, 300) : e
  if (e && typeof e === 'object') {
    const m = (e as Record<string, unknown>)['message']
    if (typeof m === 'string') return m.slice(0, 300)
  }
  return ''
}
