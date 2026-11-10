import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { RelayAuth, ENROLL_TTL_MS } from '../src/relay/auth.js'
import { EMPTY_SHA, generateKeys, keyIdFor, sha256Hex, signedHeaders, signRequest, type KeyPair } from '../src/relay/sign.js'
import { RelayClient, RelayHttpError } from '../src/features/relay/client.js'
import { request, startTestRelay, type TestRelay } from './relay-kit.js'

let r: TestRelay
let clock = new Date('2026-11-10T12:00:00.000Z')
const keys: KeyPair = generateKeys()
const second: KeyPair = generateKeys()
let owner: RelayClient

const signed = (k: KeyPair, method: string, p: string, body?: Buffer, when = clock): Record<string, string> => signedHeaders(k, method, p, body ? sha256Hex(body) : EMPTY_SHA, when)

beforeAll(async () => {
  r = await startTestRelay({ now: () => clock })
  owner = new RelayClient(r.base, keys, () => clock)
})
afterAll(async () => {
  await r.relay.close()
})

describe('relay enrollment', () => {
  it('prints a single-use code on the first start and answers health without a signature', async () => {
    expect(r.code).toMatch(/^FRR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    const health = await request(`${r.base}/relay-api/health`)
    expect(health.body).toEqual({ ok: true })
    const unsigned = await request(`${r.base}/relay-api/info`)
    expect(unsigned.status).toBe(401)
  })

  it('refuses a wrong code and a key that is not Ed25519, then enrolls the first key as the owner', async () => {
    const anon = new RelayClient(r.base, undefined, () => clock)
    await expect(anon.json('POST', '/relay-api/enroll', { code: 'FRR-AAAA-BBBB-CCCC', publicKey: keys.publicKey, name: 'x' })).rejects.toMatchObject({ status: 401 })
    await expect(anon.json('POST', '/relay-api/enroll', { code: r.code, publicKey: Buffer.from('not a key at all, not a key at all!').toString('base64'), name: 'x' })).rejects.toMatchObject({ status: 400 })
    const out = await anon.json<{ keyId: string; relayId: string; owner: boolean }>('POST', '/relay-api/enroll', { code: r.code, publicKey: keys.publicKey, name: 'My laptop' })
    expect(out.keyId).toBe(keyIdFor(keys.publicKey))
    expect(out.owner).toBe(true)
    expect(out.relayId).toMatch(/^r-[0-9a-f]{16}$/)
    // single use
    await expect(anon.json('POST', '/relay-api/enroll', { code: r.code, publicKey: second.publicKey, name: 'again' })).rejects.toMatchObject({ status: 401 })
    const info = await owner.json<{ owner: boolean; sealed: boolean }>('GET', '/relay-api/info')
    expect(info.owner).toBe(true)
    expect(info.sealed).toBe(false)
  })

  it('makes a new code with `enroll`, which stops working after 24 hours, and the second key is not the owner', async () => {
    const auth = new RelayAuth(r.dataDir, () => clock)
    const stale = await auth.newEnrollment()
    clock = new Date(clock.getTime() + ENROLL_TTL_MS + 1000)
    const anon = new RelayClient(r.base, undefined, () => clock)
    await expect(anon.json('POST', '/relay-api/enroll', { code: stale.code, publicKey: second.publicKey, name: 'late' })).rejects.toMatchObject({ status: 401 })
    const fresh = await auth.newEnrollment()
    const out = await anon.json<{ owner: boolean }>('POST', '/relay-api/enroll', { code: fresh.code, publicKey: second.publicKey, name: 'Desktop' })
    expect(out.owner).toBe(false)
    const helper = new RelayClient(r.base, second, () => clock)
    await expect(helper.json('GET', '/relay-api/keys')).rejects.toMatchObject({ status: 403 })
  })

  it('keeps the private key out of the relay and the auth file private', async () => {
    const file = path.join(r.dataDir, 'relay', 'auth.json')
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain(keys.privateKey)
    expect(text).not.toMatch(/FRR-/)
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600')
  })

  it('lists keys for the owner and revokes one', async () => {
    const list = await owner.json<{ keys: { keyId: string; owner: boolean; revokedAt?: string; publicKey?: string }[] }>('GET', '/relay-api/keys')
    expect(list.keys).toHaveLength(2)
    expect(list.keys.every((k) => k.publicKey === undefined)).toBe(true)
    expect(list.keys.find((k) => k.owner)?.keyId).toBe(keyIdFor(keys.publicKey))
    await expect(owner.json('DELETE', `/relay-api/keys/${keyIdFor(keys.publicKey)}`)).rejects.toMatchObject({ status: 409 })
    await owner.json('DELETE', `/relay-api/keys/${keyIdFor(second.publicKey)}`)
    const helper = new RelayClient(r.base, second, () => clock)
    await expect(helper.json('GET', '/relay-api/info')).rejects.toMatchObject({ status: 401 })
  })
})

describe('signature failures', () => {
  const url = (): string => `${r.base}/relay-api/info`

  it('refuses a date outside the five minute window, early or late', async () => {
    for (const skew of [-6 * 60_000, 6 * 60_000]) {
      const res = await request(url(), 'GET', undefined, signed(keys, 'GET', '/relay-api/info', undefined, new Date(clock.getTime() + skew)))
      expect(res.status).toBe(401)
      expect(res.body.error).toContain('five minute')
    }
    const ok = await request(url(), 'GET', undefined, signed(keys, 'GET', '/relay-api/info', undefined, new Date(clock.getTime() - 4 * 60_000)))
    expect(ok.status).toBe(200)
  })

  it('refuses a bad signature, a signature for another path or method, and a different body than the one signed', async () => {
    const good = signed(keys, 'GET', '/relay-api/info')
    expect((await request(url(), 'GET', undefined, { ...good, 'X-FormRec-Signature': Buffer.alloc(64, 1).toString('base64') })).status).toBe(401)
    const other = signed(keys, 'GET', '/relay-api/keys')
    expect((await request(url(), 'GET', undefined, other)).status).toBe(401)
    const put = signed(keys, 'PUT', '/relay-api/info')
    expect((await request(url(), 'GET', undefined, put)).status).toBe(401)
    // The signature covers the body hash: a body that is not the signed one is refused.
    const body = Buffer.from(JSON.stringify({ files: [] }))
    const headers = signed(keys, 'POST', '/relay-api/recordings/nothing-2026/publish', Buffer.from('{}'))
    const res = await request(`${r.base}/relay-api/recordings/nothing-2026/publish`, 'POST', body, headers)
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('X-FormRec-Sha256')
    // A signature made by another key under this key's id.
    const forged = { ...signed(second, 'GET', '/relay-api/info'), 'X-FormRec-Key': keyIdFor(keys.publicKey) }
    expect((await request(url(), 'GET', undefined, forged)).status).toBe(401)
  })

  it('refuses a replay of an accepted request inside the window', async () => {
    const headers = signed(keys, 'GET', '/relay-api/info')
    expect((await request(url(), 'GET', undefined, headers)).status).toBe(200)
    const again = await request(url(), 'GET', undefined, headers)
    expect(again.status).toBe(401)
    expect(again.body.error).toContain('already')
  })

  it('refuses a revoked key and an unknown key', async () => {
    const date = clock.toISOString()
    const sig = signRequest(second.privateKey, 'GET', '/relay-api/info', date, EMPTY_SHA)
    const res = await request(url(), 'GET', undefined, { 'X-FormRec-Key': keyIdFor(second.publicKey), 'X-FormRec-Date': date, 'X-FormRec-Sha256': EMPTY_SHA, 'X-FormRec-Signature': sig })
    expect(res.status).toBe(401)
    expect(res.body.error).toContain('revoked')
    const stranger = generateKeys()
    await expect(new RelayClient(r.base, stranger, () => clock).json('GET', '/relay-api/info')).rejects.toBeInstanceOf(RelayHttpError)
  })
})
