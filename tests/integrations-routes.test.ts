/**
 * The integrations feature's routes against a local fake of every service (no real network): the connections store
 * and its redaction, Slack and Teams messages, Jira, Linear and GitHub issues, Notion and Confluence pages, the
 * no-token links, page export, webhooks on events, and meetings from a calendar link.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer } from '../src/server/http.js'
import { Library } from '../src/store/library.js'
import { feature } from '../src/features/integrations/index.js'
import { AiEngine } from '../src/features/ai/engine.js'
import type { FeatureContext } from '../src/features/types.js'
import { verify } from '../src/features/integrations/webhooks.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const TOKEN = 'i'.repeat(40)
let server: http.Server
let base: string
let library: Library
let dataDir: string
let fake: Fake
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REC = 'demo-bug-2026-11-10'

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}/api/integrations${p}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> }
}

beforeAll(async () => {
  fake = await fakeServices()
  dataDir = await tempDir('formrec-int-')
  library = new Library(dataDir)
  await library.prepare(REC)
  await writeFile(path.join(library.folder(REC), 'video.webm'), 'webm')
  await library.save({
    formrec: 1, id: REC, title: 'Export <b>button</b> & crash', summary: 'The export button crashes.', source: 'person', createdAt: '2026-11-10T10:00:00.000Z',
    video: 'video.webm', durationMs: 65_000,
    chapters: [{ stepId: 'a', title: 'Open export', say: '', startMs: 0, endMs: 30_000, code: [] }, { stepId: 'b', title: 'Crash', say: '', startMs: 30_000, endMs: 65_000, code: [] }],
  })
  // ai.json as the ai feature itself writes it (outputs.<kind>.text), not a shape assumed here.
  const ai = new AiEngine({ library, dataDir })
  await ai.set(REC, 'summary', { text: 'AI: clicking Export crashes the app.', provider: 'agent' })
  await ai.set(REC, 'issue-jira', { text: 'Jira report. Steps: open, click Export. Expected: a file. Actual: crash.', provider: 'agent' })
  await ai.set(REC, 'issue-github', { text: 'GitHub issue. Steps: open, click Export. Expected: a file. Actual: crash.', provider: 'agent' })
  await writeFile(path.join(library.folder(REC), 'share.json'), JSON.stringify({ url: 'https://videos.example.com/demo-bug/', poster: 'https://videos.example.com/demo-bug/poster.png', posterUrl: 'javascript:alert(1)' }))
  let port: number | undefined
  const ctx: FeatureContext = { library, dataDir, token: TOKEN, events: library.events, port: () => port, now: () => new Date('2026-11-10T09:00:00Z'), webDir: dataDir }
  server = createServer({ library, token: TOKEN, webDir: dataDir, routes: [feature.routes!(ctx)] })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  base = `http://127.0.0.1:${port}`
  await feature.start!(ctx)
})
afterAll(async () => {
  await feature.stop!()
  await new Promise<void>((r) => server.close(() => r()))
  await fake.close()
})

describe('connections', () => {
  it('needs the token', async () => {
    expect((await fetch(`${base}/api/integrations`)).status).toBe(401)
  })

  it('saves a service privately and never returns its secret in full', async () => {
    const hook = `${fake.base}/slack/T000/B000/XXXXsecretXXXX`
    const saved = await api('PUT', '/services/slack', { webhookUrl: hook, channel: '#product' })
    expect(saved.status).toBe(200)
    const file = path.join(dataDir, 'integrations', 'connections.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    expect(await readFile(file, 'utf8')).toContain('XXXXsecretXXXX')
    const state = await api('GET', '')
    expect(JSON.stringify(state.body)).not.toContain('XXXXsecretXXXX')
    const slack = state.body.services.find((s: { id: string }) => s.id === 'slack')
    expect(slack.connected).toBe(true)
    expect(slack.fields.webhookUrl).toEqual({ set: true, hint: `${new URL(fake.base).host}/...` })
    expect(slack.fields.channel).toBe('#product')
    // Saving again without the secret keeps it.
    await api('PUT', '/services/slack', { webhookUrl: '', channel: '#eng' })
    expect(await readFile(file, 'utf8')).toContain('XXXXsecretXXXX')
  })

  it('refuses plain http links to other computers and bad fields', async () => {
    expect((await api('PUT', '/services/teams', { webhookUrl: 'http://example.com/hook' })).status).toBe(400)
    expect((await api('PUT', '/services/jira', { site: 'https://x.atlassian.net', email: 'a@b.c', token: 't', project: 'bad key' })).status).toBe(400)
    expect((await api('PUT', '/services/nope', {})).status).toBe(404)
  })
})

describe('Slack and Teams', () => {
  it('posts the link, poster, title (escaped) and the ai summary to Slack', async () => {
    fake.on('POST /slack/T000/B000/XXXXsecretXXXX', { status: 200, text: 'ok' })
    const r = await api('POST', `/send/${REC}`, { to: 'slack', note: 'Look at this' })
    expect(r.status).toBe(200)
    const msg = fake.seen.at(-1)!.json as { blocks: any[]; text: string; channel: string }
    expect(msg.channel).toBe('#eng')
    expect(msg.blocks[1].text.text).toContain('<https://videos.example.com/demo-bug/|Export &lt;b&gt;button&lt;/b&gt; &amp; crash>')
    expect(msg.blocks.find((b) => b.type === 'image').image_url).toBe('https://videos.example.com/demo-bug/poster.png')
    expect(JSON.stringify(msg)).toContain('AI: clicking Export crashes the app.')
    expect(JSON.stringify(msg)).toContain('0:30  Crash')
  })

  it('leaves out the poster and summary with previews off (private previews)', async () => {
    await api('PUT', '/options', { previews: false })
    await api('POST', `/send/${REC}`, { to: 'slack' })
    const msg = fake.seen.at(-1)!.json as { blocks: any[] }
    expect(msg.blocks.some((b) => b.type === 'image')).toBe(false)
    expect(JSON.stringify(msg)).not.toContain('AI: clicking')
    await api('PUT', '/options', { previews: true })
  })

  it('posts an Adaptive Card to Teams, and reports a failing webhook', async () => {
    await api('PUT', '/services/teams', { webhookUrl: `${fake.base}/teams/hook` })
    fake.on('POST /teams/hook', [{ status: 200, text: '1' }, { status: 500, text: 'down' }])
    expect((await api('POST', `/send/${REC}`, { to: 'teams' })).status).toBe(200)
    const card = fake.seen.at(-1)!.json as any
    expect(card.type).toBe('message')
    expect(card.attachments[0].content.type).toBe('AdaptiveCard')
    expect(card.attachments[0].content.actions[0].url).toBe('https://videos.example.com/demo-bug/')
    const failed = await api('POST', `/send/${REC}`, { to: 'teams' })
    expect(failed.status).toBe(502)
    expect(failed.body.error).toContain('Teams answered 500')
  })

  it('tests a connection and keeps the result', async () => {
    const r = await api('POST', '/services/slack/test')
    expect(r.body.ok).toBe(true)
    const state = await api('GET', '')
    expect(state.body.services.find((s: { id: string }) => s.id === 'slack').lastTest.ok).toBe(true)
  })

  it('says when a service is not connected', async () => {
    const r = await api('POST', `/send/${REC}`, { to: 'notion' })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Notion is not connected')
  })
})

describe('issues', () => {
  it('creates a Jira work item with the bug report in ADF and basic auth', async () => {
    await api('PUT', '/services/jira', { site: fake.base, email: 'me@example.com', token: 'jira-token-1234', project: 'APP' })
    fake.on('POST /rest/api/3/issue', { status: 201, json: { id: '10001', key: 'APP-7' } })
    const r = await api('POST', `/send/${REC}`, { to: 'jira' })
    expect(r.body).toMatchObject({ service: 'jira', id: 'APP-7', url: `${fake.base}/browse/APP-7` })
    const seen = fake.seen.at(-1)!
    expect(seen.headers.authorization).toBe(`Basic ${Buffer.from('me@example.com:jira-token-1234').toString('base64')}`)
    const fields = (seen.json as any).fields
    expect(fields.project.key).toBe('APP')
    expect(fields.issuetype.name).toBe('Bug')
    expect(JSON.stringify(fields.description)).toContain('Jira report. Steps')
    expect(JSON.stringify(fields.description)).not.toContain('GitHub issue.')
    expect(JSON.stringify(fields.description)).toContain('"href":"https://videos.example.com/demo-bug/"')
  })

  it('creates a Linear issue through GraphQL', async () => {
    await api('PUT', '/services/linear', { token: 'lin_api_abcdef', teamId: 'team-1', teamKey: 'ENG', apiBase: fake.base })
    fake.on('POST /graphql', { json: { data: { issueCreate: { success: true, issue: { id: 'x', identifier: 'ENG-3', url: 'https://linear.app/x/issue/ENG-3' } } } } })
    const r = await api('POST', `/send/${REC}`, { to: 'linear' })
    expect(r.body).toMatchObject({ service: 'linear', id: 'ENG-3' })
    const seen = fake.seen.at(-1)!
    expect(seen.headers.authorization).toBe('lin_api_abcdef')
    expect((seen.json as any).variables.input).toMatchObject({ teamId: 'team-1', title: 'Export <b>button</b> & crash' })
    // No issue-linear output: the first issue text there is (Jira's) stands in.
    expect((seen.json as any).variables.input.description).toContain('Jira report. Steps')
  })

  it('creates a GitHub issue with the token, and without one offers the prefilled page', async () => {
    await api('PUT', '/services/github', { repo: 'acme/app' })
    const noToken = await api('POST', `/send/${REC}`, { to: 'github' })
    expect(noToken.body.error).toContain('prefilled')
    const t = await api('GET', `/targets/${REC}`)
    const gh = new URL(t.body.newIssue.github)
    expect(gh.origin + gh.pathname).toBe('https://github.com/acme/app/issues/new')
    expect(gh.searchParams.get('body')).toContain('GitHub issue. Steps')
    expect(t.body.connected['github-token']).toBe(false)
    await api('PUT', '/services/github', { repo: 'acme/app', token: 'ghp_secret', apiBase: fake.base })
    fake.on('POST /repos/acme/app/issues', { status: 201, json: { number: 12, html_url: 'https://github.com/acme/app/issues/12' } })
    const r = await api('POST', `/send/${REC}`, { to: 'github' })
    expect(r.body).toMatchObject({ service: 'github', id: '12' })
    expect(fake.seen.at(-1)!.headers.authorization).toBe('Bearer ghp_secret')
  })
})

describe('pages', () => {
  it('publishes to Notion and Confluence', async () => {
    await api('PUT', '/services/notion', { token: 'secret_notion', parentPageId: '0123456789abcdef0123456789abcdef', apiBase: fake.base })
    fake.on('POST /v1/pages', { json: { id: 'page-1', url: 'https://www.notion.so/page-1' } })
    expect((await api('POST', `/send/${REC}`, { to: 'notion' })).body).toMatchObject({ service: 'notion', url: 'https://www.notion.so/page-1' })
    const notion = fake.seen.at(-1)!
    expect(notion.headers['notion-version']).toBe('2022-06-28')
    expect((notion.json as any).children[0]).toEqual({ object: 'block', type: 'embed', embed: { url: 'https://videos.example.com/demo-bug/' } })
    await api('PUT', '/services/confluence', { site: fake.base, email: 'me@example.com', token: 'conf-token', spaceKey: 'TEAM' })
    fake.on('POST /wiki/rest/api/content', { json: { id: '77', _links: { base: `${fake.base}/wiki`, webui: '/spaces/TEAM/pages/77' } } })
    const c = await api('POST', `/send/${REC}`, { to: 'confluence' })
    expect(c.body.url).toBe(`${fake.base}/wiki/spaces/TEAM/pages/77`)
    const storage = (fake.seen.at(-1)!.json as any).body.storage.value as string
    expect(storage).toContain('&lt;b&gt;button&lt;/b&gt;')
    expect(storage).not.toContain('<b>')
  })

  it('exports Markdown and HTML as a download with the text escaped', async () => {
    const md = await fetch(`${base}/api/integrations/page/${REC}?format=md`, { headers: auth })
    expect(md.headers.get('content-disposition')).toContain(`${REC}.md`)
    const text = await md.text()
    expect(text).toContain('# Export \\<b\\>button\\</b\\> & crash')
    expect(text).toContain('https://videos.example.com/demo-bug/')
    const html = await (await fetch(`${base}/api/integrations/page/${REC}?format=html`, { headers: auth })).text()
    expect(html).toContain('<h1>Export &lt;b&gt;button&lt;/b&gt; &amp; crash</h1>')
  })
})

describe('no-token links', () => {
  it('gives mailto, Gmail, social intents and a rich link, and ignores non-http share fields', async () => {
    const t = (await api('GET', `/targets/${REC}`)).body
    expect(t.mailto.startsWith('mailto:?subject=')).toBe(true)
    expect(decodeURIComponent(t.mailto)).toContain('Preview: https://videos.example.com/demo-bug/poster.png')
    expect(t.gmail.startsWith('https://mail.google.com/mail/?view=cm')).toBe(true)
    expect(t.social.linkedin).toBe(`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent('https://videos.example.com/demo-bug/')}`)
    expect(t.social.x).toContain('twitter.com/intent/tweet')
    expect(t.social.facebook).toContain('facebook.com/sharer')
    expect(t.richLink.html).toContain('<img src="https://videos.example.com/demo-bug/poster.png"')
    expect(t.richLink.html).toContain('Export &lt;b&gt;button')
    expect(JSON.stringify(t)).not.toContain('javascript:')
    expect(t.local).toBe(false)
    expect(t.newIssue.jira).toContain('/secure/CreateIssueDetails!init.jspa?pname=APP')
    expect(t.newIssue.linear).toContain('https://linear.app/team/ENG/new?title=')
  })

  it('serves the CTA presets', async () => {
    const r = await fetch(`${base}/api/integrations/cta-presets`, { headers: auth })
    expect(((await r.json()) as { id: string }[]).map((p) => p.id)).toContain('calendly')
  })
})

describe('webhooks', () => {
  it('signs deliveries, retries a 5xx, and fires on saved and announced events', async () => {
    const add = await api('POST', '/webhooks', { label: 'Zap', url: `${fake.base}/hook`, events: ['saved', 'viewed'] })
    expect(add.status).toBe(201)
    const secret = add.body.secret as string
    expect(JSON.stringify((await api('GET', '')).body)).not.toContain(secret)
    // The test button: one try, signed.
    fake.on('POST /hook', { status: 204 })
    const test = await api('POST', `/webhooks/${add.body.id}/test`)
    expect(test.body.ok).toBe(true)
    const seen = fake.seen.at(-1)!
    expect(seen.headers['x-formrec-event']).toBe('test')
    expect(verify(secret, String(seen.headers['x-formrec-timestamp']), seen.body, String(seen.headers['x-formrec-signature']))).toBe(true)
    expect(verify('wrong-secret-0000000', String(seen.headers['x-formrec-timestamp']), seen.body, String(seen.headers['x-formrec-signature']))).toBe(false)
    // An announced event reaches it.
    const before = fake.seen.length
    const ev = await api('POST', '/events', { event: 'viewed', recording: REC, data: { viewer: 'someone' } })
    expect(ev.body.queued).toBe(1)
    await expect.poll(() => fake.seen.length, { timeout: 5000 }).toBe(before + 1)
    const viewed = fake.seen.at(-1)!.json as any
    expect(viewed).toMatchObject({ event: 'viewed', data: { viewer: 'someone', recording: { id: REC, link: 'https://videos.example.com/demo-bug/' } } })
    // A new recording fires saved.
    await library.save({ formrec: 1, id: 'second-2026-11-10', title: 'Second', summary: '', source: 'agent', createdAt: '2026-11-10T11:00:00.000Z', durationMs: 1000, chapters: [] })
    await expect.poll(() => fake.seen.filter((s) => s.headers['x-formrec-event'] === 'saved').length, { timeout: 5000 }).toBe(1)
    const deliveries = (await api('GET', '')).body.deliveries as { event: string; ok: boolean }[]
    expect(deliveries.some((d) => d.event === 'saved' && d.ok)).toBe(true)
    expect((await api('DELETE', `/webhooks/${add.body.id}`)).status).toBe(200)
  })
})

describe('meetings', () => {
  it('lists meetings from a calendar link, with the Meeting mode route', async () => {
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:standup@x', 'DTSTART:20261110T093000Z', 'DTEND:20261110T094500Z', 'SUMMARY:Standup', 'LOCATION:https://meet.google.com/abc-defg-hij', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
    fake.on('GET /cal.ics', { text: ics, type: 'text/calendar' })
    expect((await api('PUT', '/services/calendar', { url: `${fake.base}/cal.ics`.replace('http://', 'http://') })).status).toBe(200)
    const m = (await api('GET', '/meetings')).body
    expect(m.connected).toBe(true)
    expect(m.meetings).toHaveLength(1)
    expect(m.meetings[0]).toMatchObject({ title: 'Standup', joinUrl: 'https://meet.google.com/abc-defg-hij' })
    expect(m.meetings[0].record).toBe(`#/record?mode=audio&meeting=${m.meetings[0].id}`)
    expect((await api('POST', '/services/calendar/test')).body.detail).toContain('1 meetings')
  })
})
