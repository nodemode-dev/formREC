/**
 * Two findings of the 0.7.0 audit, closed (R4-42):
 *   5a  The SAML sign-in records (<data>/sso/saml-state.json) that are there but cannot be read used to be taken as empty,
 *       which forgot the assertions already used and then wrote over the file. Now every SAML step refuses: the start of a
 *       sign-in, the response from the identity provider (from a request of ours or from an app tile) and single logout
 *       answer 503 with a page that says sign-in is paused, no session is made, and the file is left as it was for the
 *       owner. With no file at all (a new server) sign-in works as before, and it works again once the file is removed.
 *   5b  A sign-in the identity provider started answers no request of ours, so only its NotOnOrAfter bounded how long a
 *       captured one could be posted. Now it is refused once it is older than five minutes (its IssueInstant, with the
 *       minute of clock skew), whatever NotOnOrAfter the provider gave; a sign-in started here keeps its own bound (the
 *       request it answers lives five minutes).
 * A real relay and the test identity provider (saml-idp.ts). Needs `npm run build`.
 */
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SamlCache, SamlStateError } from '../src/features/sso/saml-state.js'
import { UNSOLICITED_MAX_AGE_MS } from '../src/features/sso/saml.js'
import { tempDir } from './helpers.js'
import { request } from './relay-kit.js'
import { buildResponse } from './saml-idp.js'
import { startSamlWorld, type SamlWorld } from './saml-world.js'

let w: SamlWorld
const stateFile = (): string => path.join(w.r.dataDir, 'sso', 'saml-state.json')
const DAMAGED = '{"requests": [ {"key": "acme.test|_x", "at": 1, '

beforeAll(async () => {
  w = await startSamlWorld('acme.test', {}, { idpInitiated: true })
}, 180_000)
afterAll(async () => {
  await w?.close()
})

describe('sign-in records that cannot be read (5a)', () => {
  it('refuse at the cache: reading, taking a request and remembering an assertion all throw, and the file is untouched', async () => {
    const dir = await tempDir('formrec-saml-state-')
    const cache = new SamlCache(dir, 'acme.test')
    expect(await cache.getAsync('_none')).toBeNull()
    await cache.saveAsync('_kept', 'v')
    expect(await cache.getAsync('_kept')).toBe('v')
    const file = path.join(dir, 'sso', 'saml-state.json')
    await writeFile(file, DAMAGED)
    await expect(cache.getAsync('_kept')).rejects.toBeInstanceOf(SamlStateError)
    await expect(cache.consumeAsync('_kept')).rejects.toThrow(/sign-in records cannot be read \(sso\/saml-state\.json is unreadable/)
    await expect(cache.saveIfAbsentAsync('_assertion', '', Date.now() + 60_000)).rejects.toBeInstanceOf(SamlStateError)
    await expect(cache.saveAsync('_new', 'v')).rejects.toBeInstanceOf(SamlStateError)
    expect(await readFile(file, 'utf8')).toBe(DAMAGED)
    await writeFile(file, JSON.stringify({ requests: 'not a list' }))
    await expect(cache.getAsync('_kept')).rejects.toBeInstanceOf(SamlStateError)
  })

  it('pause every SAML step on the relay with a clear page and no session, and sign-in works again once the file is removed', async () => {
    const before = await w.sessionCount()
    const begun = await w.begin('/')
    await writeFile(stateFile(), DAMAGED)

    const start = await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/login?return=%2F`)
    expect(start.status).toBe(503)
    expect(start.text).toMatch(/Single sign-on is paused/)
    expect(start.text).not.toMatch(/saml-state/)

    const answer = await w.post(buildResponse(w.options(begun.req, 'paused@acme.test')), begun)
    expect(answer.status).toBe(503)
    expect(answer.text).toMatch(/cannot read its sign-in records/)
    expect(answer.headers['set-cookie']?.join(';') ?? '').not.toMatch(/frs_sess=[A-Za-z0-9]/)

    const tile = await w.tilePost(buildResponse(w.tileOptions('paused.tile@acme.test')))
    expect(tile.status).toBe(503)
    expect(tile.headers['set-cookie']?.join(';') ?? '').not.toMatch(/frs_sess=[A-Za-z0-9]/)

    expect(await w.sessionCount()).toBe(before)
    expect(await w.relayPerson('paused@acme.test')).toBeUndefined()
    expect(await w.relayPerson('paused.tile@acme.test')).toBeUndefined()
    expect(await readFile(stateFile(), 'utf8')).toBe(DAMAGED)

    await rm(stateFile())
    expect((await w.signIn('after@acme.test')).status).toBe(303)
    expect((await w.tilePost(buildResponse(w.tileOptions('after.tile@acme.test')))).status).toBe(303)
    expect(await w.sessionCount()).toBe(before + 2)
  })
})

describe('the age of a sign-in the identity provider started (5b)', () => {
  it('is five minutes', () => {
    expect(UNSOLICITED_MAX_AGE_MS).toBe(5 * 60_000)
  })

  it('refuses a tile sign-in issued twenty minutes ago that the provider made valid for an hour, and accepts one issued three minutes ago', async () => {
    const old = new Date(Date.now() - 20 * 60_000)
    const before = await w.sessionCount()
    const stale = await w.tilePost(buildResponse(w.tileOptions('stale.tile@acme.test', { now: old, notBefore: -60, notOnOrAfter: 3600 })))
    expect(stale.status).toBe(403)
    expect(stale.text).toMatch(/expired or is not valid yet/)
    expect(await w.sessionCount()).toBe(before)
    expect(await w.relayPerson('stale.tile@acme.test')).toBeUndefined()

    const recent = new Date(Date.now() - 3 * 60_000)
    expect((await w.tilePost(buildResponse(w.tileOptions('recent.tile@acme.test', { now: recent, notBefore: -60, notOnOrAfter: 3600 })))).status).toBe(303)
  })

  it('refuses one issued six and a half minutes ago (past five minutes and the minute of skew)', async () => {
    const out = await w.tilePost(buildResponse(w.tileOptions('edge.tile@acme.test', { now: new Date(Date.now() - 390_000), notBefore: -60, notOnOrAfter: 3600 })))
    expect(out.status).toBe(403)
  })

  it('leaves a sign-in started here to its request: an answer the provider made valid for an hour is still taken', async () => {
    expect((await w.signIn('long.sp@acme.test', { notOnOrAfter: 3600 })).status).toBe(303)
  })
})
