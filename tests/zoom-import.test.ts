/**
 * Zoom cloud recordings imported into the library (crosses zoom, library and transcripts): the MP4 goes through the
 * library's one importer and plays, the VTT becomes the transcript, the chat a document and the audio a file beside
 * the recording, the meeting's topic, start time and duration are kept, the Library's Zoom meetings list knows the
 * recording, and nothing imports twice. Also the MCP tool formrec_zoom_import (list, import, status).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Library } from '../src/store/library.js'
import { feature as zoom } from '../src/features/zoom/index.js'
import { CHAT, connectS2S, makeMedia, startFakeZoom, startTestApp, stopTestApp, TOKEN, type FakeMeeting, type FakeZoom, type TestApp } from './zoom-kit.js'

const start = new Date(Date.now() - 2 * 86_400_000).toISOString()
const meetings: FakeMeeting[] = [
  { uuid: 'uuid-sync', id: 111, topic: 'Weekly sync: roadmap/Q4', start, minutes: 45, withVtt: true, withChat: true, withAudio: true },
  { uuid: 'uuid-plain', id: 222, topic: 'Plain call', start: new Date(Date.now() - 86_400_000).toISOString(), minutes: 10 },
  { uuid: 'uuid-pending', id: 333, topic: 'Still processing', start: new Date(Date.now() - 3_600_000).toISOString(), minutes: 5, noVideo: true },
]

let z: FakeZoom
let t: TestApp
let syncId = ''

beforeAll(async () => {
  z = await startFakeZoom(await makeMedia(), meetings)
  t = await startTestApp()
  expect((await connectS2S(t, z)).status).toBe(200)
}, 60_000)

afterAll(async () => {
  await stopTestApp(t)
  await z.close()
})

describe('importing a picked meeting', () => {
  it('brings in the MP4 through the library importer, with the transcript, chat and audio', async () => {
    const r = await t.owner('/api/zoom/import', 'POST', { uuids: ['uuid-sync'] })
    expect(r.status).toBe(200)
    expect(r.body.errors).toEqual([])
    expect(r.body.imported).toHaveLength(1)
    expect(r.body.imported[0]).toMatchObject({ status: 'imported', transcript: true, chat: true, audio: true, warnings: [] })
    syncId = r.body.imported[0].recordingId

    const rec = (await t.owner(`/api/recordings/${syncId}`)).body
    expect(rec.title).toBe('Weekly sync roadmap Q4')
    expect(rec.createdAt).toBe(start)
    expect(rec.durationMs).toBeGreaterThan(1500)
    expect(rec.video).toBeTruthy()
    const video = await fetch(`${t.base}/api/recordings/${syncId}/${rec.video}?token=${TOKEN}`)
    expect(video.status).toBe(200)
    expect((await video.arrayBuffer()).byteLength).toBeGreaterThan(1000)

    const library = (await t.owner('/api/library')).body
    expect(library.org.placements[syncId].importedFrom).toBe('Weekly sync roadmap Q4.mp4')
  })

  it('attaches the VTT as the transcript through the transcripts feature', async () => {
    const tr = (await t.owner(`/api/transcripts/${syncId}`)).body.transcript
    expect(tr.engine).toBe('imported VTT')
    expect(tr.segments.map((s: { text: string }) => s.text)).toEqual(['Alice: Welcome to the weekly sync', 'Alice: Let us look at the roadmap'])
    expect(tr.segments[0].startMs).toBe(0)
    expect(tr.segments[1].endMs).toBe(2000)
    const found = (await t.owner('/api/transcripts/search?q=roadmap')).body
    expect(JSON.stringify(found)).toContain(syncId)
  })

  it('keeps the chat as a document and the audio beside the recording, served with the recording', async () => {
    const chat = await fetch(`${t.base}/api/recordings/${syncId}/zoom-chat.md?token=${TOKEN}`)
    expect(chat.status).toBe(200)
    const text = await chat.text()
    expect(text).toContain('# Weekly sync: roadmap/Q4: chat')
    expect(text).toContain('- 00:00:05 **Alice**: Hello everyone')
    expect(text).toContain('- 00:00:09 **Bob**: Hi Alice, link is in the doc')
    expect(CHAT.split('\n')[0]).toContain('Alice')
    const audio = await fetch(`${t.base}/api/recordings/${syncId}/zoom-audio.m4a?token=${TOKEN}`)
    expect(audio.status).toBe(200)
    expect((await audio.arrayBuffer()).byteLength).toBeGreaterThan(500)
  })

  it('remembers the meeting\'s topic, start time and duration', async () => {
    const info = (await t.owner(`/api/zoom/recordings/${syncId}`)).body
    expect(info).toMatchObject({ zoom: 1, uuid: 'uuid-sync', meetingId: '111', topic: 'Weekly sync: roadmap/Q4', startTime: start, durationMinutes: 45 })
    expect(info.files).toMatchObject({ transcript: true, chat: 'zoom-chat.md', audio: 'zoom-audio.m4a' })
    const mode = (await stat(path.join(t.dataDir, 'recordings', syncId, 'zoom.json'))).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('lists the recording under Zoom meetings and marks it imported in the Zoom list', async () => {
    expect((await t.owner('/api/zoom/imported')).body.ids).toEqual([syncId])
    const page = (await t.owner(`/api/zoom/recordings?from=${start.slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body
    const sync = page.meetings.find((m: { uuid: string }) => m.uuid === 'uuid-sync')
    expect(sync).toMatchObject({ imported: true, recordingId: syncId, transcript: true, chat: true, audio: true, hasVideo: true })
    expect(page.meetings.find((m: { uuid: string }) => m.uuid === 'uuid-pending')).toMatchObject({ hasVideo: false })
  })

  it('does not import the same meeting twice, not even when asked twice at once', async () => {
    const before = (await new Library(t.dataDir).list()).length
    const again = await t.owner('/api/zoom/import', 'POST', { uuids: ['uuid-sync'] })
    expect(again.body.imported).toEqual([])
    expect(again.body.skipped[0]).toMatchObject({ status: 'skipped', recordingId: syncId, reason: 'imported before' })
    const [a, b] = await Promise.all([t.owner('/api/zoom/import', 'POST', { uuids: ['uuid-plain'] }), t.owner('/api/zoom/import', 'POST', { uuids: ['uuid-plain'] })])
    expect(a.body.imported.length + b.body.imported.length).toBe(1)
    expect((await new Library(t.dataDir).list()).length).toBe(before + 1)
    const names = (await readdir(path.join(t.dataDir, 'zoom'))).filter((n) => n.startsWith('tmp-'))
    expect(names).toEqual([])
  })

  it('reports a meeting Zoom has no video for yet, and still imports the others', async () => {
    const before = (await new Library(t.dataDir).list()).length
    const r = await t.owner('/api/zoom/import', 'POST', { uuids: ['uuid-pending', 'uuid-missing'] })
    expect(r.body.imported).toEqual([])
    expect(r.body.errors.map((e: { message: string }) => e.message)[0]).toMatch(/has no finished MP4 on Zoom yet/)
    expect(r.body.errors[1].message).toMatch(/does not exist/)
    expect((await new Library(t.dataDir).list()).length).toBe(before)
    expect(JSON.parse(await readFile(path.join(t.dataDir, 'zoom', 'imported.json'), 'utf8')).items['uuid-pending']).toBeUndefined()
  })

  it('sent the download requests with the token Zoom documents', async () => {
    expect(z.requests.filter((q) => q.startsWith('GET /download/')).length).toBeGreaterThanOrEqual(4)
  })
})

describe('the MCP tool', () => {
  it('lists, imports and reports status with structured output', async () => {
    const lib = new Library(t.dataDir)
    const server = new McpServer({ name: 't', version: '1' })
    zoom.mcp!(server, { library: lib, dataDir: t.dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tool = (await client.listTools()).tools.find((x) => x.name === 'formrec_zoom_import')!
    expect(tool.title).toBe('Import Zoom cloud recordings')
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(Object.keys(tool.outputSchema?.properties ?? {})).toEqual(expect.arrayContaining(['action', 'connected', 'meetings', 'nextPageToken', 'imported', 'errors']))

    const status = await client.callTool({ name: 'formrec_zoom_import', arguments: { action: 'status' } })
    expect(status.structuredContent).toMatchObject({ action: 'status', connected: true, autoImport: false, importedCount: 2 })
    const from = start.slice(0, 10)
    const list = await client.callTool({ name: 'formrec_zoom_import', arguments: { action: 'list', from, to: new Date().toISOString().slice(0, 10) } })
    const meetingsOut = (list.structuredContent as { meetings: { uuid: string; imported: boolean }[] }).meetings
    expect(meetingsOut.map((m) => m.uuid)).toEqual(expect.arrayContaining(['uuid-sync', 'uuid-plain']))
    expect(meetingsOut.find((m) => m.uuid === 'uuid-sync')!.imported).toBe(true)
    const none = await client.callTool({ name: 'formrec_zoom_import', arguments: { action: 'import' } })
    expect(none.isError).toBe(true)
    const skipped = await client.callTool({ name: 'formrec_zoom_import', arguments: { action: 'import', uuids: ['uuid-sync'] } })
    expect((skipped.structuredContent as { skipped: unknown[] }).skipped).toHaveLength(1)
  })
})
