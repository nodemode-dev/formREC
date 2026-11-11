/**
 * formrec_objects_content on the awkward cases: a meeting imported from Zoom (its meeting details come from the Zoom
 * sidecar and its chat file is reported, never read out), ids that try to leave the library, a sidecar that is not
 * valid, and the same recording asked for twice.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Library } from '../src/store/library.js'
import { buildServer } from '../src/mcp/server.js'
import { writeSidecar } from '../src/features/store.js'
import { ZoomFileSchema } from '../src/features/zoom/import.js'
import { importTranscript } from '../src/features/transcripts/index.js'
import { tempDir } from './helpers.js'

let library: Library
let dataDir: string
let client: Client
const CHAT = 'zoom chat line that must stay in its file'

const base = { formrec: 1, summary: '', source: 'person', mode: 'screen', video: 'video.webm', chapters: [], createdAt: '2026-10-20T10:00:00.000Z', durationMs: 60_000 } as const
const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'formrec_objects_content', arguments: args })) as { content: { text: string }[]; structuredContent?: any; isError?: boolean }

beforeAll(async () => {
  dataDir = await tempDir('formrec-objects-content-')
  library = new Library(dataDir)
  await library.save({ ...base, id: 'zoom-call', title: 'Zoom call' } as never)
  await writeSidecar(library, 'zoom-call', 'zoom', ZoomFileSchema, { zoom: 1, uuid: 'abc==', meetingId: '123', topic: 'Quarterly review', startTime: '2026-10-20T09:00:00Z', durationMinutes: 45, importedAt: '2026-10-21T09:00:00.000Z', files: { video: 'video.mp4', transcript: true, chat: 'zoom-chat.md' }, warnings: [] })
  await writeFile(path.join(library.folder('zoom-call'), 'zoom-chat.md'), CHAT)
  await importTranscript(library, 'zoom-call', { text: '0:00 Hello from the Zoom transcript.', format: 'txt' })
  await library.save({ ...base, id: 'bad-sidecar', title: 'Bad sidecar' } as never)
  await writeFile(path.join(library.folder('bad-sidecar'), 'zoom.json'), '{"zoom": 2}')
  const server = buildServer({ library, playerBase: async () => 'http://127.0.0.1:1/' }, '0.0.0-test')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
}, 60_000)
afterAll(async () => client?.close())

describe('formrec_objects_content, awkward cases', () => {
  it('reads a Zoom import as a meeting with its Zoom details and transcript, and never the chat text', async () => {
    const r = await call({ ids: ['zoom-call'], include: ['meeting', 'transcript', 'summary'] })
    const o = r.structuredContent.objects[0]
    expect(o).toMatchObject({ id: 'zoom-call', status: 'ok', kind: 'meeting', via: 'zoom' })
    expect(o.content.meeting.value).toMatchObject({ via: 'zoom', title: 'Quarterly review', zoom: { meetingId: '123', transcriptFromZoom: true, chat: true } })
    expect(o.content.transcript.value.text).toContain('Hello from the Zoom transcript.')
    expect(r.content[0]!.text).not.toContain(CHAT)
  })

  it('answers ids that try to leave the library as not found, one result each, and the rest still answer', async () => {
    const ids = ['../zoom-call', '..', 'zoom-call/../../x', '/etc/passwd', 'zoom-call']
    const r = await call({ ids, include: ['summary'] })
    expect(r.isError).not.toBe(true)
    expect(r.structuredContent.objects.map((o: any) => [o.id, o.status])).toEqual(ids.map((id) => [id, id === 'zoom-call' ? 'ok' : 'not_found']))
    expect(r.structuredContent.found).toBe(1)
  })

  it('treats a sidecar that is not valid as a plain video and still answers', async () => {
    const r = await call({ ids: ['bad-sidecar'], include: ['summary', 'meeting'] })
    const o = r.structuredContent.objects[0]
    expect(o).toMatchObject({ status: 'ok', kind: 'video' })
    expect(o.content.meeting.status).toBe('empty')
  })

  it('answers the same id twice, in the order asked', async () => {
    const r = await call({ ids: ['zoom-call', 'zoom-call'], include: ['summary'] })
    expect(r.structuredContent.objects.map((o: any) => o.id)).toEqual(['zoom-call', 'zoom-call'])
  })
})
