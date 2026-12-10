/**
 * The window key: what tells the FormREC window apart from every other caller holding the run's token. The run's token
 * lives on disk (<data>/token) so `formrec url` and scripts can open the app, which means any program on this computer
 * can read it; the window key never touches the disk. `formrec serve` makes one per run. The address it prints (the
 * desktop app reads that line from its pipe) carries no key, only a one-use claim code in the fragment (`#claim=`),
 * which never reaches a server log or the browser's history; the page trades it once for the key (POST
 * /api/window/claim), keeps the key in sessionStorage and sends it as the `x-formrec-window` header.
 *
 * Window-only routes (answering an agent's question, the outside-agents policy, Settings, Agents, the relay bridge's
 * switch, the terminals and the window's own command stream) refuse a request without it. A page opened another way
 * (`formrec url`) works as before, but cannot answer agents or change who may act. A request the window makes while
 * it runs an agent's command carries `x-formrec-agent`, and is never the window's own (an agent cannot drive the
 * window to change who may act).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const WINDOW_HEADER = 'x-formrec-window'
export const WINDOW_PARAM = 'window'
/** The fragment parameter of the printed address: a one-use code the page trades for the key. */
export const CLAIM_PARAM = 'claim'
/** Set by the window on requests an agent's command caused (web/src/api.ts). */
export const AGENT_MARK_HEADER = 'x-formrec-agent'
export const WINDOW_ONLY =
  'Only the FormREC window can do this: answering an agent\'s question, changing which agents may act, and the window\'s own controls need the key FormREC gave the window it opened. Open FormREC from its app or from `formrec serve` and do it there.'

const KEY = /^[A-Za-z0-9_-]{32,128}$/

/** A new window key: url-safe, 43 characters. */
export function newWindowKey(): string {
  return randomBytes(32).toString('base64url')
}

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Checks a presented key against the hash of the one this run made. */
export class WindowKey {
  private readonly hash: Buffer

  constructor(key: string = newWindowKey()) {
    if (!KEY.test(key)) throw new Error('a window key is 32 to 128 url-safe characters')
    this.hash = digest(key)
  }

  matches(given: unknown): boolean {
    if (typeof given !== 'string' || !KEY.test(given)) return false
    return timingSafeEqual(digest(given), this.hash)
  }

  /** Whether the request carries this run's window key in its header (never in the query string), not on an agent's behalf. */
  held(req: IncomingMessage): boolean {
    if (req.headers[AGENT_MARK_HEADER] !== undefined) return false
    const raw = req.headers[WINDOW_HEADER]
    return this.matches(Array.isArray(raw) ? raw[0] : raw)
  }

  /** Answers 403 and returns false when the request is not the window's. */
  require(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.held(req)) return true
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: WINDOW_ONLY, code: 'window-only' }))
    return false
  }
}

/** For routes given the key through FeatureContext: with no key at all (a context built without one), refuse. */
export function requireWindow(key: WindowKey | undefined, req: IncomingMessage, res: ServerResponse): boolean {
  if (key) return key.require(req, res)
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ error: WINDOW_ONLY, code: 'window-only' }))
  return false
}

const MAX_CLAIMS = 16

/**
 * One-use codes for the printed address: each is good for one claim of the key, held in memory only. The oldest code
 * is dropped when more than 16 wait.
 */
export class WindowClaims {
  private readonly codes = new Set<string>()

  constructor(private readonly key: string) {}

  mint(): string {
    const code = randomBytes(24).toString('base64url')
    this.codes.add(code)
    if (this.codes.size > MAX_CLAIMS) this.codes.delete(this.codes.values().next().value as string)
    return code
  }

  /** The key, once per code; undefined for a code never given or already used. */
  redeem(code: unknown): string | undefined {
    if (typeof code !== 'string' || !this.codes.has(code)) return undefined
    this.codes.delete(code)
    return this.key
  }
}
