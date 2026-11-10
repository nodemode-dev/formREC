/**
 * What SAML sign-in must remember between two requests (R4-42), kept in the sso store (<data>/sso/saml-state.json, 0600):
 *   requests  the ids of the AuthnRequests this relay made, 5 minutes each, taken out when a response answers one (single
 *             use, atomically), so a response that answers nothing, or answers twice, is refused
 *   seen      the ids of the assertions already accepted, kept until the assertion would have expired anyway, so a
 *             replayed assertion is refused
 *   logins    one entry per browser that began a sign-in: the RelayState we sent, the request id, where to return to
 * `SamlCache` is node-saml's CacheProvider over this store, one per connection (keys carry the domain, so a response from
 * one provider cannot answer a request sent to another). One writer at a time per data folder; the file is bounded.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { CacheItem, CacheProvider } from '@node-saml/node-saml'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { SSO_FEATURE } from './model.js'
import { serial } from './lock.js'

export const REQUEST_MS = 5 * 60_000
const MAX = 2000

const StateSchema = z.object({
  requests: z.array(z.object({ key: z.string().max(400), at: z.number(), value: z.string().max(100) })).max(MAX).default([]),
  seen: z.array(z.object({ key: z.string().max(400), until: z.number() })).max(MAX * 5).default([]),
  logins: z.array(z.object({ relay: z.string().length(64), domain: z.string().max(253), requestId: z.string().max(200), ret: z.string().max(300), until: z.number() })).max(MAX).default([]),
})
type State = z.infer<typeof StateSchema>

const lockKey = (dataDir: string): string => `${dataDir}#saml-state`

/** The sign-in records are there but cannot be read: SAML sign-in stops until the owner repairs or removes the file. */
export class SamlStateError extends Error {}

/**
 * The stored state; nothing yet when there is no file. A file that is there but cannot be read (damaged, or not valid)
 * refuses the sign-in instead of starting from nothing, which would forget the assertions already used (so one could be
 * replayed) and then write over the file the owner needs to look at.
 */
async function load(dataDir: string): Promise<State> {
  try {
    return (await readFeatureJson(dataDir, SSO_FEATURE, 'saml-state', StateSchema)) ?? StateSchema.parse({})
  } catch (error) {
    throw new SamlStateError(`the sign-in records cannot be read (${(error as Error).message}); repair or remove the file to sign people in again`)
  }
}

function pruned(state: State, now: number): State {
  return {
    requests: state.requests.filter((r) => r.at + REQUEST_MS > now).slice(-MAX),
    seen: state.seen.filter((s) => s.until > now).slice(-MAX * 5),
    logins: state.logins.filter((l) => l.until > now).slice(-MAX),
  }
}

/** Run a change against the stored state, serialized, expired entries dropped before and after. */
async function change<T>(dataDir: string, now: () => number, work: (state: State) => { state: State; result: T }): Promise<T> {
  return serial(lockKey(dataDir), async () => {
    const out = work(pruned(await load(dataDir), now()))
    await writeFeatureJson(dataDir, SSO_FEATURE, 'saml-state', StateSchema, pruned(out.state, now()))
    return out.result
  })
}

/** node-saml's cache of request ids and assertion ids for one connection, over the sso store. */
export class SamlCache implements CacheProvider {
  constructor(private readonly dataDir: string, private readonly domain: string, private readonly now: () => number = Date.now) {}

  private key(id: string): string {
    return `${this.domain}|${id.length > 200 ? createHash('sha256').update(id).digest('hex') : id}`
  }

  saveAsync(key: string, value: string): Promise<CacheItem | null> {
    const at = this.now()
    return change(this.dataDir, this.now, (s) => ({ state: { ...s, requests: [...s.requests.filter((r) => r.key !== this.key(key)), { key: this.key(key), at, value }] }, result: { value, createdAt: at } }))
  }

  async getAsync(key: string): Promise<string | null> {
    const found = (await load(this.dataDir)).requests.find((r) => r.key === this.key(key) && r.at + REQUEST_MS > this.now())
    return found?.value ?? null
  }

  removeAsync(key: string | null): Promise<string | null> {
    if (key === null) return Promise.resolve(null)
    return change(this.dataDir, this.now, (s) => ({ state: { ...s, requests: s.requests.filter((r) => r.key !== this.key(key)) }, result: s.requests.find((r) => r.key === this.key(key))?.value ?? null }))
  }

  /** Take a request id out and answer its value, in one step: of two copies of one response, one gets it. */
  consumeAsync(key: string): Promise<string | null> {
    return change(this.dataDir, this.now, (s) => {
      const found = s.requests.find((r) => r.key === this.key(key))
      return { state: { ...s, requests: s.requests.filter((r) => r.key !== this.key(key)) }, result: found ? found.value : null }
    })
  }

  /** Remember an assertion id until `expiresAtMs`; false when it was already remembered (a replay). */
  saveIfAbsentAsync(key: string, _value: string, expiresAtMs: number): Promise<boolean> {
    return change(this.dataDir, this.now, (s) => {
      if (s.seen.some((e) => e.key === this.key(key))) return { state: s, result: false }
      return { state: { ...s, seen: [...s.seen, { key: this.key(key), until: expiresAtMs }] }, result: true }
    })
  }
}

const relayHash = (relayState: string): string => createHash('sha256').update(relayState).digest('hex')

/** A browser began a sign-in: remember its RelayState (only the hash) with the request id and the page to return to. */
export function rememberLogin(dataDir: string, now: () => number, login: { relayState: string; domain: string; requestId: string; ret: string }): Promise<void> {
  return change(dataDir, now, (s) => ({ state: { ...s, logins: [...s.logins, { relay: relayHash(login.relayState), domain: login.domain, requestId: login.requestId, ret: login.ret, until: now() + REQUEST_MS }] }, result: undefined }))
}

/** The sign-in a RelayState names, taken out so it works once; undefined when unknown, expired or for another domain. */
export function takeLogin(dataDir: string, now: () => number, relayState: string, domain: string): Promise<{ requestId: string; ret: string } | undefined> {
  return change(dataDir, now, (s) => {
    const found = s.logins.find((l) => l.relay === relayHash(relayState) && l.domain === domain)
    return { state: { ...s, logins: s.logins.filter((l) => l !== found) }, result: found ? { requestId: found.requestId, ret: found.ret } : undefined }
  })
}
