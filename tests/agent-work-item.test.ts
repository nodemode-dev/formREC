/**
 * "Send the prompt to Jira as a work item" (Loom's Record for agent, opened as a Jira work item assigned to an agent)
 * against a local fake of Jira Cloud that refuses any request not shaped as Atlassian documents it:
 * POST /rest/api/3/issue with {"fields": {project.key, issuetype.name, summary, description (Atlassian Document
 * Format), labels, assignee.accountId}} and Basic auth, GET /rest/api/3/user/search?query=&maxResults= for a name or an
 * email. Covered: the module, the loopback route of the real app, and the MCP tool through a client.
 * Pages: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post and
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/#api-rest-api-3-user-search-get
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { readConnections, saveService } from '../src/features/integrations/connections.js'
import { createAgentWorkItem, pickUser, PROMPT_MAX } from '../src/features/integrations/agent-work-item.js'
import { subjectOf } from '../src/features/integrations/subject.js'
import { assigneeFrom } from '../web/src/ai-jira.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
const USERS = [
  { accountId: '5b10ac8d82e05b22cc7d4ef5', accountType: 'atlassian', displayName: 'Ana Ruiz', emailAddress: 'ana@example.com', active: true },
  { accountId: '712020:0a1b2c3d-1111-2222-3333-444455556666', accountType: 'app', displayName: 'Claude Agent', active: true },
  { accountId: '712020:0a1b2c3d-1111-2222-3333-444455557777', accountType: 'app', displayName: 'Review Bot', active: true },
]

interface Seen { method: string; path: string; auth: string; body?: any }
let jira: http.Server
let site: string
const seen: Seen[] = []
let issueStatus = 201

beforeAll(async () => {
  jira = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const raw = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method ?? '', path: `${url.pathname}${url.search}`, auth: String(req.headers['authorization'] ?? ''), body: raw ? JSON.parse(raw) : undefined })
      const reply = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
      if (req.headers['authorization'] !== `Basic ${Buffer.from('owner@example.com:api-token-1').toString('base64')}`) return reply(401, { message: 'Client must be authenticated' })
      if (req.method === 'GET' && url.pathname === '/rest/api/3/user/search') {
        const q = (url.searchParams.get('query') ?? '').toLowerCase()
        if (url.searchParams.get('maxResults') !== '20') return reply(400, { errorMessages: ['maxResults is expected'] })
        return reply(200, USERS.filter((u) => `${u.displayName} ${u.emailAddress ?? ''}`.toLowerCase().includes(q)))
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        const f = JSON.parse(raw)?.fields
        const problems: string[] = []
        if (typeof f?.project?.key !== 'string') problems.push('project.key')
        if (typeof f?.issuetype?.name !== 'string') problems.push('issuetype.name')
        if (typeof f?.summary !== 'string' || f.summary.length > 255) problems.push('summary')
        if (f?.description?.type !== 'doc' || f.description.version !== 1 || !Array.isArray(f.description.content)) problems.push('description must be Atlassian Document Format')
        if (f?.assignee !== undefined && typeof f.assignee.accountId !== 'string') problems.push('assignee.accountId')
        if (problems.length > 0) return reply(400, { errors: { fields: problems }, errorMessages: [] })
        if (issueStatus !== 201) return reply(issueStatus, { errorMessages: [], errors: { assignee: 'User cannot be assigned issues.' } })
        return reply(201, { id: '10001', key: 'OPS-7', self: `${site}/rest/api/3/issue/10001` })
      }
      reply(404, { message: 'not found' })
    })
  })
  await new Promise<void>((r) => jira.listen(0, '127.0.0.1', r))
  site = `http://127.0.0.1:${(jira.address() as AddressInfo).port}`
})
afterAll(async () => { await new Promise((r) => jira.close(r)) })

const connect = (dataDir: string) => saveService(dataDir, 'jira', { site, email: 'owner@example.com', token: 'api-token-1', project: 'OPS', issueType: 'Task' })
const adfText = (doc: any): string => JSON.stringify(doc)

async function world() {
  const dataDir = await tempDir('formrec-awi-')
  const app = createApp({ dataDir, token: TOKEN, webDir: '/nonexistent', guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await app.features.library.save({
    formrec: 1, id: 'billing', title: 'Billing page', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 6000,
    chapters: [{ stepId: 'b', title: 'Fix the total', say: 'We need to fix the rounding on the total.', startMs: 0, endMs: 3000, code: [] }],
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  return { app, dataDir, base }
}
const post = (base: string, rec: string, body: unknown) => fetch(`${base}/api/integrations/agent-work-item/${rec}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

describe('createAgentWorkItem', () => {
  it('creates the work item in the documented shape with the assignee from an account id', async () => {
    const { app, dataDir } = await world()
    await connect(dataDir)
    seen.length = 0
    const rec = (await app.features.library.get('billing'))!
    const s = await subjectOf(app.features.library, rec)
    const done = await createAgentWorkItem(await readConnections(dataDir), s, { prompt: '# Task for Claude Code: Billing page\n\n1. Fix the total', assignee: { kind: 'agent', accountId: USERS[1]!.accountId } })
    expect(done).toMatchObject({ service: 'jira', id: 'OPS-7', url: `${site}/browse/OPS-7`, truncated: false, assignee: { accountId: USERS[1]!.accountId, kind: 'agent' } })
    expect(seen).toHaveLength(1)
    const call = seen[0]!
    expect(call).toMatchObject({ method: 'POST', path: '/rest/api/3/issue' })
    expect(call.body.fields).toMatchObject({ project: { key: 'OPS' }, issuetype: { name: 'Task' }, summary: 'Agent task: Billing page', labels: ['formrec', 'agent-prompt'], assignee: { accountId: USERS[1]!.accountId } })
    expect(call.body.fields.description).toMatchObject({ type: 'doc', version: 1 })
    expect(adfText(call.body.fields.description)).toContain('Task for Claude Code: Billing page')
    expect(adfText(call.body.fields.description)).toContain(s.link)
    await app.close()
  })

  it('looks a name or an email up with Find users, matching the kind, and leaves the work item unassigned without an assignee', async () => {
    const { app, dataDir } = await world()
    await connect(dataDir)
    const s = await subjectOf(app.features.library, (await app.features.library.get('billing'))!)
    const c = await readConnections(dataDir)
    seen.length = 0
    const agent = await createAgentWorkItem(c, s, { prompt: 'x', assignee: { kind: 'agent', query: 'Claude Agent' } })
    expect(agent.assignee).toMatchObject({ accountId: USERS[1]!.accountId, displayName: 'Claude Agent', kind: 'agent' })
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/rest/api/3/user/search?query=Claude%20Agent&maxResults=20' })
    expect(seen[1]!.body.fields.assignee).toEqual({ accountId: USERS[1]!.accountId })
    const person = await createAgentWorkItem(c, s, { prompt: 'x', assignee: { kind: 'person', query: 'ana@example.com' } })
    expect(person.assignee?.accountId).toBe(USERS[0]!.accountId)
    seen.length = 0
    const nobody = await createAgentWorkItem(c, s, { prompt: 'x' })
    expect(nobody.assignee).toBeUndefined()
    expect(seen).toHaveLength(1)
    expect(seen[0]!.body.fields).not.toHaveProperty('assignee')
    await app.close()
  })

  it('refuses an unclear assignee before creating anything, naming the candidates', async () => {
    const { app, dataDir } = await world()
    await connect(dataDir)
    const s = await subjectOf(app.features.library, (await app.features.library.get('billing'))!)
    const c = await readConnections(dataDir)
    seen.length = 0
    await expect(createAgentWorkItem(c, s, { prompt: 'x', assignee: { kind: 'agent', query: 'e' } })).rejects.toThrow(/More than one agent \(app\) account matches "e": Claude Agent, Review Bot/)
    await expect(createAgentWorkItem(c, s, { prompt: 'x', assignee: { kind: 'agent', query: 'Ana' } })).rejects.toThrow(/found no agent \(app\) account for "Ana"; it found Ana Ruiz \(atlassian\)/)
    expect(seen.every((x) => x.method === 'GET')).toBe(true)
    expect(() => pickUser(USERS.slice(1), 'zzz', 'person')).toThrow(/Jira found no person/)
    await app.close()
  })

  it('cuts a prompt over the description limit and says so; reports Jira\'s refusal without the token', async () => {
    const { app, dataDir } = await world()
    await connect(dataDir)
    const s = await subjectOf(app.features.library, (await app.features.library.get('billing'))!)
    const c = await readConnections(dataDir)
    seen.length = 0
    const long = await createAgentWorkItem(c, s, { prompt: 'word '.repeat(PROMPT_MAX) })
    expect(long.truncated).toBe(true)
    expect(adfText(seen[0]!.body.fields.description).length).toBeLessThan(PROMPT_MAX + 1000)
    issueStatus = 400
    const refused = await createAgentWorkItem(c, s, { prompt: 'x', assignee: { kind: 'agent', accountId: USERS[1]!.accountId } }).catch((e: Error) => e)
    issueStatus = 201
    expect((refused as Error).message).toContain('Jira answered 400')
    expect((refused as Error).message).not.toContain('api-token-1')
    await expect(createAgentWorkItem({ ...c, services: {} }, s, { prompt: 'x' })).rejects.toThrow('Jira is not connected')
    await app.close()
  })
})

describe('the loopback route', () => {
  it('turns the recording into the prompt for the chosen agent and sends it', async () => {
    const { app, dataDir, base } = await world()
    await connect(dataDir)
    seen.length = 0
    const res = await post(base, 'billing', { target: 'cursor', assignee: { kind: 'agent', query: 'Claude Agent' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ service: 'jira', id: 'OPS-7', assignee: { displayName: 'Claude Agent' } })
    const issue = seen.find((x) => x.method === 'POST')!
    expect(adfText(issue.body.fields.description)).toContain('Task for Cursor: Billing page')
    expect(adfText(issue.body.fields.description)).toContain('rounding on the total')
    await app.close()
  })

  it('needs the token, a connected Jira, a known recording and a valid body', async () => {
    const { app, dataDir, base } = await world()
    expect((await fetch(`${base}/api/integrations/agent-work-item/billing`, { method: 'POST', body: '{}' })).status).toBe(401)
    const notConnected = await post(base, 'billing', {})
    expect(notConnected.status).toBe(400)
    expect((await notConnected.json() as { error: string }).error).toContain('Jira is not connected')
    await connect(dataDir)
    expect((await post(base, 'nothing', {})).status).toBe(404)
    expect((await post(base, 'billing', { target: 'vim' })).status).toBe(400)
    expect((await post(base, 'billing', { assignee: { kind: 'robot', query: 'x' } })).status).toBe(400)
    issueStatus = 400
    const refused = await post(base, 'billing', { assignee: { kind: 'agent', accountId: USERS[1]!.accountId } })
    issueStatus = 201
    expect(refused.status).toBe(502)
    await app.close()
  })
})

describe('formrec_agent_prompt_to_jira', () => {
  it('is a tool with a title, open-world annotations and an output schema, and creates the work item', async () => {
    const { app, dataDir } = await world()
    await connect(dataDir)
    const server = buildServer({ library: app.features.library, playerBase: async () => undefined }, '0.0.0-test')
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'formrec_agent_prompt_to_jira')!
    expect(tool.title).toBe('Send the prompt for an agent to Jira as a work item')
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(tool.outputSchema).toBeDefined()
    seen.length = 0
    const r = (await client.callTool({ name: 'formrec_agent_prompt_to_jira', arguments: { recording: 'billing', target: 'codex', assignee: { kind: 'person', query: 'ana@example.com' } } })) as { structuredContent?: any; isError?: boolean }
    expect(r.isError).toBeUndefined()
    expect(r.structuredContent).toMatchObject({ id: 'OPS-7', assignee: { accountId: USERS[0]!.accountId, kind: 'person' } })
    expect(adfText(seen.find((x) => x.method === 'POST')!.body.fields.description)).toContain('Task for Codex: Billing page')
    const bad = (await client.callTool({ name: 'formrec_agent_prompt_to_jira', arguments: { recording: 'nope' } })) as { isError?: boolean }
    expect(bad.isError).toBe(true)
    await client.close()
    await app.close()
  }, 60_000)
})

describe('the player row', () => {
  it('tells an account id from a name or an email, and an empty box from both', () => {
    expect(assigneeFrom('agent', '')).toBeUndefined()
    expect(assigneeFrom('agent', '  ')).toBeUndefined()
    expect(assigneeFrom('agent', '5b10ac8d82e05b22cc7d4ef5')).toEqual({ kind: 'agent', accountId: '5b10ac8d82e05b22cc7d4ef5' })
    expect(assigneeFrom('person', '712020:0a1b2c3d-1111-2222-3333-444455556666')).toEqual({ kind: 'person', accountId: '712020:0a1b2c3d-1111-2222-3333-444455556666' })
    expect(assigneeFrom('person', ' ana@example.com ')).toEqual({ kind: 'person', query: 'ana@example.com' })
    expect(assigneeFrom('agent', 'Claude Agent')).toEqual({ kind: 'agent', query: 'Claude Agent' })
  })
})

export type { App }
