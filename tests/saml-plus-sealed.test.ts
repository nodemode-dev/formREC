/**
 * IdP-initiated sign-in and single logout on a sealed relay across a restart (R4-42 with R4-50): a real relay with
 * FORMREC_RELAY_SEAL_KEY and the test identity provider. A tile sign-in, then the relay restarts: the session, the NameID
 * and SessionIndex kept for logout, the connection and the SP signing key all survive; the same tile response played
 * again is refused (the replay cache survived); sign-out still signs its LogoutRequest with the same key (the certificate
 * in the metadata is unchanged); a LogoutRequest from the provider ends the session and is refused when replayed after
 * another restart. Then every file in the relay's data folder starts with a seal magic and none holds the private key, the
 * person, the SessionIndex or the logout request id in the clear. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, X509Certificate } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { startRelay } from '../src/relay/server.js'
import { request, WEB } from './relay-kit.js'
import { buildLogoutRequest, buildResponse, readSpLogout, redirectLogout, verifyRedirectSignature } from './saml-idp.js'
import { IDP_ENTITY, startSamlWorld, type SamlWorld } from './saml-world.js'

const KEY = randomBytes(32).toString('base64')
const PERSON = 'sam.sealed@acme.test'
const INDEX = 'SEALED-SESSION-INDEX-0001'
const LOGOUT_ID = '_sealed-logout-request-0001'
let w: SamlWorld

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(f)))
    else out.push(f)
  }
  return out
}

/** Stop the relay and start it again on the same folder, port and key. */
async function restart(): Promise<void> {
  const port = w.r.relay.port
  await w.r.relay.close()
  w.r.relay = await startRelay({ dataDir: w.r.dataDir, port, host: '127.0.0.1', webDir: WEB, log: () => undefined, sealKey: KEY })
}

const certOfMetadata = async (): Promise<string> => {
  const xml = (await request(w.sp.metadataUrl.replace(/^https?:\/\/[^/]+/, w.r.base))).text
  return new X509Certificate(Buffer.from(/<ds:X509Certificate>([^<]+)</.exec(xml)![1]!, 'base64')).toString()
}

beforeAll(async () => {
  w = await startSamlWorld('acme.test', { sealKey: KEY }, { idpInitiated: true })
}, 120_000)
afterAll(async () => {
  await w?.close()
})

describe('IdP-initiated sign-in and single logout on a sealed relay', () => {
  it('signs in from a tile, survives a restart, refuses the tile response again, and signs out with the same key', async () => {
    const cert = await certOfMetadata()
    const xml = buildResponse(w.tileOptions(PERSON, { sessionIndex: INDEX, assertionId: '_sealed-tile-assertion-0001' }))
    const done = await w.tilePost(xml, `/v/${'A'.repeat(22)}`)
    expect(done.status).toBe(303)
    expect(done.headers.location).toBe(`/v/${'A'.repeat(22)}`)
    const cookie = done.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_sess='))!

    await restart()
    expect(await w.sessions()).toEqual([expect.objectContaining({ email: PERSON, via: 'saml', nameId: PERSON, sessionIndex: INDEX })])
    expect((await request(`${w.r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: cookie })).body.viewer.email).toBe(PERSON)
    expect((await w.tilePost(xml)).status).toBe(403)
    expect(await certOfMetadata()).toBe(cert)

    const out = await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })
    expect(out.body.logout).toBeTruthy()
    expect(verifyRedirectSignature(out.body.logout, cert)).toBe(true)
    expect(readSpLogout(out.body.logout)).toMatchObject({ nameId: PERSON, sessionIndex: INDEX })
    expect(await w.sessionCount()).toBe(0)
  })

  it('ends a session on a LogoutRequest after a restart, and refuses the same request after another', async () => {
    const cert = await certOfMetadata()
    await w.tileSession(PERSON, { sessionIndex: INDEX })
    await restart()
    const asked = buildLogoutRequest({ issuer: IDP_ENTITY, destination: w.sp.logoutUrl, nameId: PERSON, sessionIndexes: [INDEX], id: LOGOUT_ID })
    const url = redirectLogout(w.sp.logoutUrl, 'request', asked.xml, w.idp)
    const query = url.split('?')[1]!
    const ended = await w.sloGet(query)
    expect(ended.status).toBe(303)
    expect(verifyRedirectSignature(ended.headers.location!, cert)).toBe(true)
    expect(await w.sessionCount()).toBe(0)

    await w.tileSession(PERSON, { sessionIndex: INDEX })
    await restart()
    const replay = await w.sloGet(query)
    expect(replay.status).toBe(400)
    expect(replay.text).toMatch(/already received/)
    expect(await w.sessionCount()).toBe(1)
  })

  it('keeps all of it sealed: every file starts with a seal magic, none holds the key or the sign-in in the clear, all are private', async () => {
    const files = await walk(w.r.dataDir)
    const rel = new Set(files.map((f) => path.relative(w.r.dataDir, f).split(path.sep).join('/')))
    for (const must of ['sso/saml-keys.json', 'sso/saml-state.json', 'sso/config.json']) expect(rel.has(must), must).toBe(true)
    const known = [PERSON, INDEX, LOGOUT_ID, 'PRIVATE KEY', 'BEGIN CERTIFICATE', 'MIIE', IDP_ENTITY, 'acme.test']
    const plain: string[] = []
    for (const f of files) {
      const raw = await readFile(f)
      const head = raw.subarray(0, 8).toString()
      if (head !== 'FRSEALJ1' && head !== 'FRSEAL01') plain.push(path.relative(w.r.dataDir, f))
      for (const s of known) if (raw.includes(Buffer.from(s))) plain.push(`${path.relative(w.r.dataDir, f)} holds "${s}"`)
      expect((await stat(f)).mode & 0o077, path.relative(w.r.dataDir, f)).toBe(0)
    }
    expect(plain).toEqual([])
  })
})
