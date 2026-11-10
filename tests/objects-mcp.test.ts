/**
 * The object tools (Loom MCP V2's counterpart: one set for videos and meeting recordings) as an agent sees them,
 * through an MCP client on a real server over real library files in a temp folder: titles, annotations and output
 * schemas like the other tools, the list across both kinds with filters and paging, batch content with one result and
 * one status per id and per component, sharing with people, comments and reactions on a meeting recording, and the
 * folder operations. No existing tool is renamed or removed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Library } from '../src/store/library.js'
import { buildServer, CORE_TOOLS } from '../src/mcp/server.js'
import { writeSidecar } from '../src/features/store.js'
import { MeetingFileSchema } from '../src/features/meetings/meeting-file.js'
import { importTranscript } from '../src/features/transcripts/index.js'
import { MAX_BATCH } from '../src/features/objects/handlers.js'
import { tempDir } from './helpers.js'

let library: Library
let client: Client
let dataDir: string

const base = { formrec: 1, summary: '', source: 'person', mode: 'screen', video: 'video.webm', chapters: [] } as const
const rec = (id: string, extra: Record<string, unknown>) => library.save({ ...base, id, title: id, createdAt: '2026-10-20T10:00:00.000Z', durationMs: 60_000, ...extra } as never)

type Reply = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean }
const call = async (name: string, args: Record<string, unknown>): Promise<Reply> => (await client.callTool({ name, arguments: args })) as Reply

beforeAll(async () => {
  dataDir = await tempDir('formrec-objects-')
  library = new Library(dataDir)
  await rec('demo-video', { title: 'Onboarding demo', summary: 'Shows the first run.', createdAt: '2026-10-21T09:00:00.000Z', chapters: [{ stepId: 'a', title: 'Sign in', say: '', startMs: 0, endMs: 20_000, code: [] }] })
  await rec('weekly-sync', { title: 'Weekly sync', createdAt: '2026-10-22T09:00:00.000Z', mode: 'audio' })
  await rec('old-call', { title: 'Old call', createdAt: '2026-09-01T09:00:00.000Z', mode: 'audio' })
  await writeSidecar(library, 'weekly-sync', 'meetings', MeetingFileSchema, { meetings: 1, via: 'notetaker', title: 'Weekly sync', product: 'Zoom', attendees: ['ana@example.com'], startedAt: '2026-10-22T09:00:00.000Z', consent: { posted: true } })
  await writeSidecar(library, 'old-call', 'meetings', MeetingFileSchema, { meetings: 1, via: 'this-computer', title: 'Old call', attendees: [], startedAt: '2026-09-01T09:00:00.000Z', consent: { posted: false } })
  await importTranscript(library, 'demo-video', { text: '0:00 Welcome to the product tour.\n0:05 Click sign in to begin.', format: 'txt' })
  const server = buildServer({ library, playerBase: async () => 'http://127.0.0.1:1/' }, '0.0.0-test')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
}, 60_000)
afterAll(async () => client?.close())

describe('object tools: registration', () => {
  it('adds the seven tools with titles, honest annotations and output schemas, and keeps every existing tool', async () => {
    const tools = (await client.listTools()).tools
    const by = new Map(tools.map((t) => [t.name, t]))
    for (const name of ['formrec_objects_list', 'formrec_objects_content', 'formrec_object_share', 'formrec_object_interact', 'formrec_folder_create', 'formrec_folder_update', 'formrec_folder_delete']) {
      const t = by.get(name)
      expect(t, name).toBeDefined()
      expect(t!.title, name).toBeTruthy()
      expect(t!.outputSchema, name).toBeDefined()
      expect(t!.annotations, name).toBeDefined()
    }
    expect(by.get('formrec_objects_list')!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    expect(by.get('formrec_objects_content')!.annotations).toMatchObject({ readOnlyHint: true })
    expect(by.get('formrec_folder_delete')!.annotations).toMatchObject({ destructiveHint: true })
    expect(by.get('formrec_object_interact')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
    for (const name of [...CORE_TOOLS, 'formrec_comment_add', 'formrec_reaction_add', 'formrec_library_move', 'formrec_library_folders', 'formrec_agent_prompt', 'formrec_share', 'formrec_create_issue']) expect(by.has(name), name).toBe(true)
  })
})

describe('formrec_objects_list', () => {
  it('lists videos and meeting recordings together, newest first, and filters by kind, date and words', async () => {
    const all = await call('formrec_objects_list', {})
    expect(all.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(['weekly-sync', 'demo-video', 'old-call'])
    expect(all.structuredContent.objects.find((o: { id: string }) => o.id === 'weekly-sync')).toMatchObject({ kind: 'meeting', via: 'notetaker', shared: false })
    const meetings = await call('formrec_objects_list', { kind: 'meeting' })
    expect(meetings.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(['weekly-sync', 'old-call'])
    const videos = await call('formrec_objects_list', { kind: 'video' })
    expect(videos.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(['demo-video'])
    const october = await call('formrec_objects_list', { createdAfter: '2026-10-01' })
    expect(october.structuredContent.total).toBe(2)
    expect((await call('formrec_objects_list', { query: 'onboarding' })).structuredContent.objects).toHaveLength(1)
    expect((await call('formrec_objects_list', { createdAfter: 'soon' })).isError).toBe(true)
  })

  it('pages with a cursor', async () => {
    const first = await call('formrec_objects_list', { limit: 2 })
    expect(first.structuredContent).toMatchObject({ count: 2, total: 3, nextCursor: '2' })
    const second = await call('formrec_objects_list', { limit: 2, cursor: first.structuredContent.nextCursor })
    expect(second.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(['old-call'])
    expect(second.structuredContent.nextCursor).toBeUndefined()
  })
})

describe('formrec_objects_content', () => {
  it('returns several recordings in the order asked, each with its own status and component statuses', async () => {
    const r = await call('formrec_objects_content', { ids: ['weekly-sync', 'missing-one', 'demo-video'], include: ['summary', 'chapters', 'transcript', 'share', 'meeting'] })
    expect(r.isError).toBeUndefined()
    const o = r.structuredContent.objects
    expect(o.map((x: { id: string; status: string }) => `${x.id}:${x.status}`)).toEqual(['weekly-sync:ok', 'missing-one:not_found', 'demo-video:ok'])
    expect(r.structuredContent).toMatchObject({ requested: 3, found: 2 })
    const video = o[2]
    expect(video.title).toBe('Onboarding demo')
    expect(video.content.summary).toEqual({ status: 'ready', value: 'Shows the first run.' })
    expect(video.content.chapters.value).toEqual([{ title: 'Sign in', startMs: 0, endMs: 20_000 }])
    expect(video.content.transcript.status).toBe('ready')
    expect(video.content.transcript.value.text).toContain('Welcome to the product tour.')
    expect(video.content.share).toMatchObject({ status: 'empty' })
    expect(video.content.meeting).toMatchObject({ status: 'empty', reason: 'not a meeting recording' })
    const meeting = o[0]
    expect(meeting.kind).toBe('meeting')
    expect(meeting.content.transcript).toMatchObject({ status: 'empty' })
    expect(meeting.content.meeting.value).toMatchObject({ via: 'notetaker', product: 'Zoom', attendees: ['ana@example.com'], recap: null, actionItems: [] })
  })

  it('cuts a long transcript at the limit and says so', async () => {
    const long = Array.from({ length: 400 }, (_, i) => `${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')} Line number ${i} of the long tour.`).join('\n')
    await importTranscript(library, 'old-call', { text: long, format: 'txt' })
    const r = await call('formrec_objects_content', { ids: ['old-call'], include: ['transcript'], maxTranscriptChars: 500 })
    const t = r.structuredContent.objects[0].content.transcript.value
    expect(t.truncated).toBe(true)
    expect(t.text.length).toBeLessThanOrEqual(504)
  })

  it('refuses more than the batch limit and an empty list', async () => {
    const many = Array.from({ length: MAX_BATCH + 1 }, (_, i) => `r-${i}`)
    expect((await call('formrec_objects_content', { ids: many })).isError).toBe(true)
    expect((await call('formrec_objects_content', { ids: [] })).isError).toBe(true)
    expect((await call('formrec_objects_content', { ids: ['../etc'] })).structuredContent.objects[0]).toMatchObject({ status: 'not_found' })
  })

  it('reads dev logs and the agent prompt as components of their own', async () => {
    const r = await call('formrec_objects_content', { ids: ['demo-video'], include: ['dev_log', 'agent_prompt', 'tasks', 'links', 'comments'], target: 'cursor' })
    const c = r.structuredContent.objects[0].content
    expect(c.dev_log.status).toBe('empty')
    expect(c.agent_prompt.value.text).toContain('Task for Cursor')
    expect(c.tasks.status).toBe('empty')
    expect(c.comments.value).toEqual({ comments: [], reactions: [] })
  })
})

describe('comments and reactions on a meeting recording', () => {
  it('adds a comment and a reaction through one tool and reads them back in the content', async () => {
    const c = await call('formrec_object_interact', { id: 'weekly-sync', type: 'comment', text: 'Please send the notes.', atMs: 12_000 })
    expect(c.isError).toBeUndefined()
    expect(c.structuredContent).toMatchObject({ type: 'comment', kind: 'meeting' })
    const r = await call('formrec_object_interact', { id: 'weekly-sync', type: 'reaction', reaction: 'clap', atMs: 30_000 })
    expect(r.structuredContent).toMatchObject({ type: 'reaction', kind: 'meeting' })
    const back = (await call('formrec_objects_content', { ids: ['weekly-sync'], include: ['comments'] })).structuredContent.objects[0].content.comments.value
    expect(back.comments[0]).toMatchObject({ text: 'Please send the notes.', atMs: 12_000 })
    expect(back.reactions[0]).toMatchObject({ kind: 'clap', atMs: 30_000 })
    expect((await call('formrec_object_interact', { id: 'weekly-sync', type: 'comment' })).isError).toBe(true)
    expect((await call('formrec_object_interact', { id: 'weekly-sync', type: 'reaction' })).isError).toBe(true)
  })
})

describe('formrec_object_share', () => {
  it('makes a people share, keeps the people already on it and answers without a link while sharing is off', async () => {
    const one = await call('formrec_object_share', { id: 'demo-video', people: ['Ana@Example.com'], message: 'Have a look' })
    expect(one.isError).toBeUndefined()
    expect(one.structuredContent).toMatchObject({ privacy: 'people', people: ['ana@example.com'], added: ['ana@example.com'] })
    const two = await call('formrec_object_share', { id: 'demo-video', people: ['bo@example.com', 'ana@example.com'] })
    expect(two.structuredContent.people).toEqual(['ana@example.com', 'bo@example.com'])
    expect(two.structuredContent.added).toEqual(['bo@example.com'])
    const listed = await call('formrec_objects_list', { scope: 'shared' })
    expect(listed.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(['demo-video'])
    expect(listed.structuredContent.objects[0]).toMatchObject({ shared: true, privacy: 'people' })
    const content = await call('formrec_objects_content', { ids: ['demo-video'], include: ['share'] })
    expect(content.structuredContent.objects[0].content.share).toMatchObject({ status: 'ready', value: { privacy: 'people' } })
    expect((await call('formrec_object_share', { id: 'nothing-here', people: ['a@example.com'] })).isError).toBe(true)
    expect((await call('formrec_object_share', { id: 'demo-video', people: ['not-an-email'] })).isError).toBe(true)
  })
})

describe('folder tools', () => {
  it('creates a folder with recordings in it, nests one, renames, moves and deletes with confirm', async () => {
    const made = await call('formrec_folder_create', { name: 'Customer calls', ids: ['weekly-sync', 'old-call'] })
    const id = made.structuredContent.folder.id as string
    expect(made.structuredContent.moved.sort()).toEqual(['old-call', 'weekly-sync'])
    expect((await call('formrec_objects_list', { folder: id })).structuredContent.total).toBe(2)
    const child = await call('formrec_folder_create', { name: 'Q4', parent: id })
    const childId = child.structuredContent.folder.id as string
    expect(child.structuredContent.folder.parentId).toBe(id)
    const renamed = await call('formrec_folder_update', { id: childId, name: 'Q4 2026' })
    expect(renamed.structuredContent.folder.name).toBe('Q4 2026')
    const top = await call('formrec_folder_update', { id: childId, parent: null })
    expect(top.structuredContent.folder.parentId).toBeUndefined()
    expect((await call('formrec_folder_update', { id })).isError).toBe(true)
    expect((await call('formrec_folder_update', { id, parent: id })).isError).toBe(true)
    const folders = JSON.parse((await call('formrec_library_folders', {})).content[0]!.text)
    expect(folders.folders.map((f: { id: string }) => f.id)).toEqual(expect.arrayContaining([id, childId]))
    expect((await call('formrec_folder_delete', { id, confirm: 'wrong' })).isError).toBe(true)
    const gone = await call('formrec_folder_delete', { id, confirm: id })
    expect(gone.structuredContent.deleted).toEqual([id])
    expect((await call('formrec_objects_list', { folder: id })).structuredContent.total).toBe(0)
    expect((await call('formrec_objects_list', {})).structuredContent.total).toBe(3)
    expect((await call('formrec_folder_create', { name: 'Lost', parent: 'nope' })).isError).toBe(true)
  })
})
