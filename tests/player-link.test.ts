/**
 * Player links: the links in MCP answers carry no run token, only a player key that opens that one recording's player
 * (/api/player/<id> and its media) and no other route, and Settings' Rotate makes every link given so far stop working.
 * Real app on a temp data folder, its /mcp endpoint over Streamable HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp, type App } from '../src/app.js'
import type { Recording } from '../src/model/recording.js'
import { keyLinks, keyLinksIn } from '../src/mcp/player-links.js'
import { playerKey, playerKeyMatches, rotatePlayerLinks } from '../src/server/player-link.js'
import { mcpToken } from '../src/mcp/token.js'
import { WINDOW_HEADER } from '../src/server/window-key.js'
import { NO_WINDOW, tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const WINDOW = 'w'.repeat(43)
let app: App
let base: string
let client: Client

function sample(id: string): Recording {
  return {
    formrec: 1, id, title: 'Tour', summary: '', source: 'agent', createdAt: '2026-11-28T00:00:00.000Z', video: 'video.webm', durationMs: 1000,
    chapters: [{ stepId: 'a', title: 'A', say: '', startMs: 0, endMs: 1000, code: [] }],
  } as Recording
}

beforeAll(async () => {
  const dataDir = await tempDir('formrec-plink-')
  app = createApp({ dataDir, token: TOKEN, windowKey: WINDOW, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  for (const id of ['tour', 'other']) {
    await lib.save(sample(id))
    await writeFile(lib.file(id, 'video.webm'), Buffer.from('not really a video'))
  }
  client = new Client({ name: 'player-link-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${await mcpToken(dataDir)}` } } }))
})
afterAll(async () => {
  await client?.close().catch(() => undefined)
  await app?.close()
})

const answer = async (name: string, args: Record<string, unknown>): Promise<string> =>
  ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]?.text ?? ''

async function linkOf(id: string): Promise<URL> {
  const got = JSON.parse(await answer('formrec_get', { id })) as { player: string }
  return new URL(got.player)
}

const get = (p: string, auth?: string) => fetch(`${base}${p}`, auth ? { headers: { Authorization: `Bearer ${auth}` } } : {})

describe('player links in MCP answers', () => {
  it('carry no run token, only a player key for that recording', async () => {
    const text = await answer('formrec_get', { id: 'tour' })
    expect(text).not.toContain(TOKEN)
    expect(text).not.toMatch(/token=/)
    const link = await linkOf('tour')
    expect(link.origin).toBe(base)
    expect(link.hash).toBe('#/f/tour')
    expect(link.searchParams.get('token')).toBeNull()
    expect(link.searchParams.get('player')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('the key opens that recording and its media through /api/player', async () => {
    const key = (await linkOf('tour')).searchParams.get('player')!
    const rec = await get(`/api/player/tour?key=${key}`)
    expect(rec.status).toBe(200)
    expect(((await rec.json()) as Recording).id).toBe('tour')
    expect((await get('/api/player/tour', key)).status).toBe(200)
    const video = await get(`/api/player/tour/video.webm?key=${key}`)
    expect(video.status).toBe(200)
    expect(await video.text()).toBe('not really a video')
  })

  it('the key reaches no other route and no other recording', async () => {
    const key = (await linkOf('tour')).searchParams.get('player')!
    for (const p of ['/api/info', '/api/recordings', '/api/recordings/tour', '/api/recordings/tour/video.webm', '/api/agents', '/api/sessions']) {
      expect((await get(`${p}?token=${key}`)).status, p).toBe(401)
      expect((await get(p, key)).status, p).toBe(401)
    }
    expect((await get(`/api/player/other?key=${key}`)).status).toBe(401)
    expect((await get(`/api/player/other/video.webm?key=${key}`)).status).toBe(401)
    expect((await get(`/api/player/tour/recording.json?key=${key}`)).status).toBe(404)
    expect((await get(`/api/player/tour/a/b?key=${key}`)).status).toBe(404)
    expect((await fetch(`${base}/api/player/tour?key=${key}`, { method: 'DELETE' })).status).toBe(404)
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401)
    expect((await get('/api/player/tour')).status).toBe(401)
    expect((await get('/api/player/tour', TOKEN)).status).toBe(401)
  })

  it('Rotate in Settings stops every player link given so far, and new answers carry working ones', async () => {
    const old = (await linkOf('tour')).searchParams.get('player')!
    expect((await fetch(`${base}/api/agents/player-links/rotate`, { method: 'POST', headers: { Authorization: `Bearer ${old}` } })).status).toBe(401)
    expect((await fetch(`${base}/api/agents/player-links/rotate`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, [WINDOW_HEADER]: NO_WINDOW } })).status).toBe(403)
    const rotated = await fetch(`${base}/api/agents/player-links/rotate`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, [WINDOW_HEADER]: WINDOW } })
    expect(rotated.status).toBe(200)
    expect(await rotated.json()).toEqual({ rotated: true })
    expect((await get(`/api/player/tour?key=${old}`)).status).toBe(401)
    const fresh = (await linkOf('tour')).searchParams.get('player')!
    expect(fresh).not.toBe(old)
    expect((await get(`/api/player/tour?key=${fresh}`)).status).toBe(200)
  })
})

describe('keying links', () => {
  it('drops the base query, keys a recording link, and leaves other links without a secret', async () => {
    const dir = await tempDir('formrec-plink-unit-')
    const b = 'http://127.0.0.1:9/?token=secret'
    const out = await keyLinksIn(`see ${b}#/f/tour and ${b}#/demo/self-tour or ${b}#/edit/tour.`, b, dir)
    expect(out).not.toContain('secret')
    expect(out).toContain(`http://127.0.0.1:9/?player=${await playerKey(dir, 'tour')}#/f/tour and`)
    expect(out).toContain('http://127.0.0.1:9/#/demo/self-tour or')
    expect(out).toContain('http://127.0.0.1:9/#/edit/tour.')
  })

  it('walks a JSON value without changing it, and changes nothing with no base', async () => {
    const dir = await tempDir('formrec-plink-unit-')
    const value = { list: [{ player: 'http://127.0.0.1:9/#/f/a' }], n: 3, none: null }
    const out = await keyLinks(value, 'http://127.0.0.1:9/', dir)
    expect(value.list[0]!.player).toBe('http://127.0.0.1:9/#/f/a')
    expect(out.list[0]!.player).toBe(`http://127.0.0.1:9/?player=${await playerKey(dir, 'a')}#/f/a`)
    expect(out.n).toBe(3)
    expect(await keyLinks(value, undefined, dir)).toBe(value)
  })

  it('keys asked for at once on a new folder share one secret', async () => {
    const dir = await tempDir('formrec-plink-unit-')
    const keys = await Promise.all(Array.from({ length: 8 }, () => playerKey(dir, 'a')))
    expect(new Set(keys).size).toBe(1)
    expect(await playerKeyMatches(dir, 'a', keys[0])).toBe(true)
  })

  it('a key matches only its recording, never with no secret, and not after a rotation', async () => {
    const dir = await tempDir('formrec-plink-unit-')
    expect(await playerKeyMatches(dir, 'a', 'x'.repeat(43))).toBe(false)
    const key = await playerKey(dir, 'a')
    expect(await playerKeyMatches(dir, 'a', key)).toBe(true)
    expect(await playerKeyMatches(dir, 'b', key)).toBe(false)
    expect(await playerKeyMatches(dir, '../a', key)).toBe(false)
    await rotatePlayerLinks(dir)
    expect(await playerKeyMatches(dir, 'a', key)).toBe(false)
    await expect(playerKey(dir, 'Bad/Id')).rejects.toThrow(/not a recording id/)
  })
})
