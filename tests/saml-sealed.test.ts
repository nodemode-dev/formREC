/**
 * SAML sign-in on a sealed relay (R4-42 with R4-50): a real relay with FORMREC_RELAY_SEAL_KEY and the test identity provider.
 * A sign-in begun before the relay restarts is finished after it (the request cache, the RelayState and the connection
 * are sealed files that survive), the same response played again after another restart is refused (the replay cache
 * survived too), and then every file in the relay's data folder starts with a seal magic and holds none of the strings of
 * the sign-in: the person's address, the domain, the identity provider's entity id and certificate, the request ids, the
 * assertion ids. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { startRelay } from '../src/relay/server.js'
import { WEB } from './relay-kit.js'
import { buildResponse } from './saml-idp.js'
import { IDP_ENTITY, startSamlWorld, type SamlWorld } from './saml-world.js'

const KEY = randomBytes(32).toString('base64')
const PERSON = 'zed.sealed@acme.test'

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

beforeAll(async () => {
  w = await startSamlWorld('acme.test', { sealKey: KEY })
}, 120_000)
afterAll(async () => {
  await w?.close()
})

describe('SAML on a sealed relay', () => {
  it('finishes a sign-in begun before a restart, and refuses the same response after another', async () => {
    const back = `/v/${'A'.repeat(22)}`
    const begun = await w.begin(back)
    await restart()
    const xml = buildResponse(w.options(begun.req, PERSON))
    const done = await w.post(xml, begun)
    expect(done.status).toBe(303)
    expect(done.headers.location).toBe(back)
    expect((await w.relayPerson(PERSON))?.via).toBe('idp')
    const sessions = await w.sessionCount()
    expect(sessions).toBe(1)

    await restart()
    const again = await w.post(xml, begun)
    expect(again.status).toBe(400)
    // a captured response played into a new sign-in after the restart: the request it answers is spent, the assertion is known
    const second = await w.begin()
    const replay = await w.post(xml, second)
    expect(replay.status).toBe(403)
    expect(await w.sessionCount()).toBe(sessions)
  })

  it('keeps the whole sign-in sealed: every file starts with a seal magic and none holds the sign-in in the clear', async () => {
    const begun = await w.begin()
    const assertionId = 'assertion-id-sealed-marker-0001'
    expect((await w.post(buildResponse(w.options(begun.req, PERSON, { assertionId })), begun)).status).toBe(303)
    const files = await walk(w.r.dataDir)
    const rel = new Set(files.map((f) => path.relative(w.r.dataDir, f).split(path.sep).join('/')))
    for (const must of ['sso/saml-state.json', 'sso/config.json', 'workspace/people.json']) expect(rel.has(must), must).toBe(true)
    const known = [PERSON, 'acme.test', IDP_ENTITY, w.idp.cert.slice(0, 60), begun.req.id, assertionId, begun.req.relayState, 'Acme SAML']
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
