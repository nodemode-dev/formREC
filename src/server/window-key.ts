/**
 * The window's keys: what tells the FormREC window apart from every other caller holding the run's token. The run's
 * token lives on disk (<data>/token) so `formrec url` and scripts can open the app, which means any program on this
 * computer can read it; the window's keys never touch the disk. `formrec serve` makes one window key per run. The
 * address it prints (the desktop app reads that line from its pipe) carries no key, only a one-use claim code in the
 * fragment (`#claim=`), which never reaches a server log or the browser's history; the page trades it once (POST
 * /api/window/claim) for two keys, kept in sessionStorage:
 *
 * - the page key (`x-formrec-page`, derived from the window key): ordinary changes (recording, the library, edits).
 *   With the run's token, every change needs at least this one (src/server/http.ts), so a page opened another way
 *   (`formrec url`) can look but not change anything.
 * - the window key (`x-formrec-window`): the person's own decisions, which the page key never makes (http.ts
 *   PERSON_ROUTES: answering an agent, who may act, settings, credentials, the relay, profiles, sharing's sign-in).
 *   The page sends it on a change only while the browser reports a real person's gesture (user activation), which a
 *   command an agent runs in the window never has (web/src/api.ts), and on the window's own bridge routes.
 *
 * The server keeps only hashes.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const WINDOW_HEADER = 'x-formrec-window'
export const PAGE_HEADER = 'x-formrec-page'
/** The fragment parameter of the printed address: a one-use code the page trades for the keys. */
export const CLAIM_PARAM = 'claim'
export const WINDOW_ONLY =
  'Only the person at the FormREC window can do this: answering an agent\'s question, changing which agents may act, settings and credentials need the key FormREC gave the window it opened, sent from a person\'s own click or typing. Open FormREC from its app or from `formrec serve` and do it there.'
export const PAGE_ONLY =
  'Only the FormREC window can change things: this page was not opened by FormREC itself (the run\'s token alone can look, not change). Open FormREC from its app or from `formrec serve`.'

const KEY = /^[A-Za-z0-9_-]{32,128}$/

/** A new window key: url-safe, 43 characters. */
export function newWindowKey(): string {
  return randomBytes(32).toString('base64url')
}

/** The page key that goes with a window key. */
export function pageKeyOf(key: string): string {
  return createHash('sha256').update(`formrec-page-key:${key}`, 'utf8').digest('base64url')
}

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()
const header = (req: IncomingMessage, name: string): string | undefined => {
  const raw = req.headers[name]
  return Array.isArray(raw) ? raw[0] : raw
}

/** Checks presented keys against the hashes of the ones this run made. */
export class WindowKey {
  private readonly hash: Buffer
  private readonly pageHash: Buffer

  constructor(key: string = newWindowKey()) {
    if (!KEY.test(key)) throw new Error('a window key is 32 to 128 url-safe characters')
    this.hash = digest(key)
    this.pageHash = digest(pageKeyOf(key))
  }

  matches(given: unknown): boolean {
    return typeof given === 'string' && KEY.test(given) && timingSafeEqual(digest(given), this.hash)
  }

  /** Whether the request carries this run's window key in its header (never in the query string). */
  held(req: IncomingMessage): boolean {
    return this.matches(header(req, WINDOW_HEADER))
  }

  /** Whether the request carries the page key, or the window key. */
  page(req: IncomingMessage): boolean {
    const given = header(req, PAGE_HEADER)
    return (typeof given === 'string' && KEY.test(given) && timingSafeEqual(digest(given), this.pageHash)) || this.held(req)
  }

  /** Answers 403 and returns false when the request is not the person's at the window. */
  require(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.held(req)) return true
    refuseWindow(res)
    return false
  }
}

function refuseWindow(res: ServerResponse): void {
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ error: WINDOW_ONLY, code: 'window-only' }))
}

/** For routes given the key through FeatureContext: with no key at all (a context built without one), refuse. */
export function requireWindow(key: WindowKey | undefined, req: IncomingMessage, res: ServerResponse): boolean {
  if (key) return key.require(req, res)
  refuseWindow(res)
  return false
}

const MAX_CLAIMS = 16

/**
 * One-use codes for the printed address: each is good for one claim of the keys, held in memory only. The oldest code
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

  /** The keys, once per code; undefined for a code never given or already used. */
  redeem(code: unknown): { key: string; pageKey: string } | undefined {
    if (typeof code !== 'string' || !this.codes.has(code)) return undefined
    this.codes.delete(code)
    return { key: this.key, pageKey: pageKeyOf(this.key) }
  }
}
