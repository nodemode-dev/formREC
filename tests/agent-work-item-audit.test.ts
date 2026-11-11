/**
 * What goes to Jira is valid text: the prompt cut never leaves half of an emoji (a lone surrogate is not valid text and
 * Jira refuses the request), and the summary is one line (Jira refuses a summary with a line break).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { saveService, readConnections } from '../src/features/integrations/connections.js'
import { createAgentWorkItem, PROMPT_MAX } from '../src/features/integrations/agent-work-item.js'
import { tempDir } from './helpers.js'

let jira: http.Server
let site: string
const bodies: any[] = []

beforeAll(async () => {
  jira = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: '1', key: 'OPS-1', self: 'x' }))
    })
  })
  await new Promise<void>((r) => jira.listen(0, '127.0.0.1', r))
  site = `http://127.0.0.1:${(jira.address() as AddressInfo).port}`
})
afterAll(async () => { await new Promise((r) => jira.close(r)) })

const subject = { id: 'r', title: 'Billing\npage', summary: '', link: 'http://127.0.0.1:8770/#/f/r', local: true, durationMs: 1000, createdAt: '2026-11-10T10:00:00.000Z', chapters: [], ai: { issues: {} } } as never

describe('createAgentWorkItem sends valid text', () => {
  it('cuts a long prompt on a whole character and puts the summary on one line', async () => {
    const dataDir = await tempDir('formrec-awi-audit-')
    await saveService(dataDir, 'jira', { site, email: 'owner@example.com', token: 'api-token-1', project: 'OPS', issueType: 'Task' })
    const c = await readConnections(dataDir)
    // An odd number of units first, so the cut at PROMPT_MAX lands between the two halves of an emoji.
    const done = await createAgentWorkItem(c, subject, { prompt: `a${'\u{1F600}'.repeat(PROMPT_MAX)}` })
    expect(done.truncated).toBe(true)
    const fields = bodies.at(-1).fields
    const text = JSON.stringify(fields.description)
    expect(JSON.parse(text).content.every((p: any) => (p.content ?? []).every((n: any) => n.text.isWellFormed()))).toBe(true)
    expect(fields.summary).toBe('Agent task: Billing page')
  })
})
