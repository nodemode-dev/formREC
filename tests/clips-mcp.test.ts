/**
 * The clips MCP tools an agent uses, over a real MCP client and server in memory: both tools are listed with titles and
 * the right hints, formrec_list_clips shows the picks without making anything, formrec_make_clips makes a real clip
 * from a span the agent gives (moved to sentence edges), and refuses what cannot be made with a message.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ffmpegInfo } from '../src/features/edit/media.js'
import { buildServer } from '../src/mcp/server.js'
import { describe as media, fingerprint, speechTake, type Fixture } from './clips-kit.js'

type Text = { content: { type: string; text: string }[]; isError?: boolean }
const text = (r: unknown): string => (r as Text).content[0]?.text ?? ''

let canRun = false
let fx: Fixture
let client: Client

beforeAll(async () => {
  const info = await ffmpegInfo()
  let flite = false
  try { flite = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('flite') } catch { /* no ffmpeg */ }
  canRun = info.found && info.subtitles && flite
  if (!canRun) return
  fx = await speechTake()
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildServer({ library: fx.library }, '0.8.0').connect(a)
  client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
}, 300_000)

afterAll(async () => { await client?.close() })

describe('clips MCP tools', () => {
  it('lists both tools with titles and honest hints', async () => {
    if (!canRun) return
    const { tools } = await client.listTools()
    const mine = tools.filter((t) => t.name.endsWith('_clips'))
    expect(mine.map((t) => t.name).sort()).toEqual(['formrec_list_clips', 'formrec_make_clips'])
    expect(mine.find((t) => t.name === 'formrec_list_clips')?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false })
    expect(mine.find((t) => t.name === 'formrec_make_clips')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false })
    for (const t of mine) expect(t.title).toBeTruthy()
  })

  it('shows the picks without making anything, and the source stays as it is', async () => {
    if (!canRun) return
    const folder = path.join(fx.dir, 'recordings', fx.id)
    const before = await fingerprint(folder)
    const out = JSON.parse(text(await client.callTool({ name: 'formrec_list_clips', arguments: { id: fx.id, highlights: true } })))
    expect(out.clips).toEqual([])
    expect(out.picked.method).toBe('heuristic')
    expect(out.picked.highlights.length).toBeGreaterThan(0)
    for (const h of out.picked.highlights) {
      expect(h.endMs - h.startMs).toBeGreaterThanOrEqual(15_000)
      expect(h.endMs - h.startMs).toBeLessThanOrEqual(60_000)
      expect(h.why.length).toBeGreaterThan(5)
    }
    expect(await fingerprint(folder)).toEqual(before)
  })

  it('makes a clip from a span the agent gives, moved to sentence edges, and lists it', async () => {
    if (!canRun) return
    const s = fx.spans[5]!
    const made = JSON.parse(text(await client.callTool({ name: 'formrec_make_clips', arguments: { id: fx.id, shapes: ['1:1'], picks: [{ startMs: s.startMs + 2000, endMs: s.startMs + 20_000, title: 'Templates' }], captions: false } })))
    expect(made.clips).toHaveLength(1)
    expect(made.clips[0]).toMatchObject({ shape: '1:1', sourceId: fx.id, title: 'Templates' })
    const rec = (await fx.library.get(made.clips[0].id))!
    expect(rec.clipOf).toMatchObject({ id: fx.id, shape: '1:1' })
    const info = media(path.join(fx.dir, 'recordings', rec.id, rec.video!))
    expect([info.width, info.height]).toEqual([720, 720])
    expect(info.durationMs).toBeGreaterThanOrEqual(14_900)
    const listed = JSON.parse(text(await client.callTool({ name: 'formrec_list_clips', arguments: { id: fx.id } })))
    expect(listed.clips.map((c: { id: string }) => c.id)).toEqual([rec.id])
  }, 200_000)

  it('refuses an unknown recording and a recording with nothing to cut at, with a message', async () => {
    if (!canRun) return
    const unknown = await client.callTool({ name: 'formrec_make_clips', arguments: { id: 'no-such-one' } }) as Text
    expect(unknown.isError).toBe(true)
    expect(text(unknown)).toMatch(/no recording/)
    await fx.library.save({ formrec: 1, id: 'quiet-take', title: 'Quiet', summary: '', source: 'person', createdAt: '2026-11-10T11:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 30_000, chapters: [] })
    const quiet = await client.callTool({ name: 'formrec_make_clips', arguments: { id: 'quiet-take' } }) as Text
    expect(quiet.isError).toBe(true)
    expect(text(quiet)).toMatch(/transcript/)
    const tooMany = await client.callTool({ name: 'formrec_make_clips', arguments: { id: fx.id, count: 20 } }) as Text
    expect(tooMany.isError).toBe(true)
  })
})
