/**
 * Crosses apps, engage and share: a viewer comments on a share page served by the real share listener, engage
 * notifies, a test-local AppContext turns that into an AppEvent, and the Slack app sends a DM carrying the comment
 * and a link at its timestamp. Also checks that /e/ may be framed by Slack.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { engageStore } from '../src/features/engage/index.js'
import { getShare } from '../src/features/share/store.js'
import { slackApp, notificationMessage } from '../src/apps/slack.js'
import type { AppEvent } from '../src/apps/types.js'
import { BASE, makeKit, TEAM, install, type Kit } from './apps-slack-kit.js'
import { tempDir } from './helpers.js'

const TOKEN = 's'.repeat(40)
let app: App
let shareBase: string
let kit: Kit
let shareId: string

function viewerPost(p: string, body: unknown, cookie = ''): Promise<{ status: number; body: any; headers: Record<string, any> }> {
  const u = new URL(`${shareBase}${p}`)
  const payload = Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', Origin: u.origin, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'), headers: res.headers }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function viewerGet(p: string): Promise<{ status: number; headers: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    https.get(new URL(`${shareBase}${p}`), { rejectUnauthorized: false }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers })) }).on('error', reject)
  })
}

beforeAll(async () => {
  const dataDir = await tempDir('formrec-slack-x-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve('dist/web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await fetch(`${base}/api/share/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ listener: { enabled: true, port: 0 } }) })
  shareBase = `https://127.0.0.1:${((await on.json()) as any).listener.port}`
  const lib = app.features.library
  await lib.prepare('xrec')
  await writeFile(path.join(lib.folder('xrec'), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await lib.save({
    formrec: 1, id: 'xrec', title: 'Release tour', summary: 'The release', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 60_000,
    chapters: [{ stepId: 'a', title: 'Open', say: 'Welcome to the tour', startMs: 0, endMs: 60_000, code: [] }],
  })
  const made = await fetch(`${base}/api/share/recordings/xrec`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ privacy: 'link' }) })
  shareId = ((await made.json()) as any).share.shareId
  // The workspace's default asks viewers to sign in before commenting; this test's viewer comments anonymously.
  await fetch(`${base}/api/workspace/policy`, { method: 'PATCH', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ commentsNeedEmail: false }) })
  kit = await makeKit(slackApp, {}, { dataDir, library: lib })
  await install(kit)
  // The relay's AppContext bridges engage's notification to an AppEvent; this is the test-local stand-in for it.
  const store = engageStore(app.features)
  store.events.on('notification', (n) => {
    void (async () => {
      if (n.kind !== 'comment' || !n.recordingId || !n.commentId) return
      const share = await getShare(lib, n.recordingId)
      const comment = (await store.read(n.recordingId)).comments.find((c) => c.id === n.commentId)
      if (!share || !comment) return
      const event: AppEvent = { type: 'commented', shareId: share.shareId, url: `${BASE}/v/${share.shareId}`, title: 'Release tour', who: comment.authorName, detail: comment.text, atMs: comment.atMs, ts: n.at }
      kit.emit(event)
    })()
  })
  slackApp.start!(kit.ctx)
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
  await kit.slack.close()
})

describe('slack notifications from engage', () => {
  it('an engage comment on a share becomes a Slack DM with the comment and a timestamped link', async () => {
    kit.slack.replies['conversations.open'] = { ok: true, channel: { id: 'D123' } }
    const state = await viewerPost(`/s-api/${shareId}/engage/comments`, { text: 'Is this <safe> & ready?', atMs: 4000 })
    expect(state.status).toBe(201)
    const [open] = await kit.slack.waitFor('/api/conversations.open')
    expect(open!.headers.authorization).toBe(`Bearer ${TEAM.botToken}`)
    expect(open!.body).toEqual({ users: 'U_OWNER' })
    const [msg] = await kit.slack.waitFor('/api/chat.postMessage')
    expect(msg!.body.channel).toBe('D123')
    expect(msg!.body.text).toContain('commented on Release tour at 0:04')
    expect(msg!.body.text).toContain('Is this <safe> & ready?')
    expect(msg!.body.text).toContain(`${BASE}/v/${shareId}?t=4s`)
    const mrkdwn = msg!.body.blocks[0].text.text as string
    expect(mrkdwn).toContain('> Is this &lt;safe&gt; &amp; ready?')
    expect(mrkdwn).toContain(`<${BASE}/v/${shareId}?t=4s|Open at 0:04>`)
  })

  it('a view becomes one Slack message naming the viewer, with the link; its progress and end send nothing', async () => {
    kit.config.notification_channel = 'C777'
    const before = kit.slack.hits('/api/chat.postMessage').length
    kit.emit({ type: 'viewed', shareId, url: `${BASE}/v/${shareId}`, title: 'Release tour', who: 'ana@example.com', detail: '50%', ts: '2026-11-10T12:00:00Z' })
    kit.emit({ type: 'viewed', shareId, url: `${BASE}/v/${shareId}`, title: 'Release tour', who: 'ana@example.com', detail: '100%', ts: '2026-11-10T12:00:01Z' })
    kit.emit({ type: 'viewed', shareId, url: `${BASE}/v/${shareId}`, title: 'Release tour', who: 'ana@example.com', detail: '0%', ts: '2026-11-10T12:00:02Z' })
    const hits = await kit.slack.waitFor('/api/chat.postMessage', before + 1)
    expect(hits[before]!.body.channel).toBe('C777')
    expect(hits[before]!.body.text).toContain('ana@example.com watched Release tour')
    expect(hits[before]!.body.text).not.toContain('%')
    expect(hits[before]!.body.text).toContain(`${BASE}/v/${shareId}`)
    await new Promise((r) => setTimeout(r, 300))
    expect(kit.slack.hits('/api/chat.postMessage').length).toBe(before + 1)
  })

  it('posts to the configured channel instead when one is set, and ignores shared events', async () => {
    kit.config.notification_channel = 'C999'
    const before = kit.slack.hits('/api/chat.postMessage').length
    kit.emit({ type: 'reacted', shareId, url: `${BASE}/v/${shareId}`, title: 'Release tour', who: 'ana', detail: 'clap', atMs: 83_000, ts: '2026-11-10T12:00:00Z' })
    kit.emit({ type: 'shared', shareId, url: `${BASE}/v/${shareId}`, title: 'Release tour', who: 'me', ts: '2026-11-10T12:00:00Z' })
    const hits = await kit.slack.waitFor('/api/chat.postMessage', before + 1)
    await new Promise((r) => setTimeout(r, 100))
    expect(kit.slack.hits('/api/chat.postMessage')).toHaveLength(before + 1)
    expect(hits[before]!.body.channel).toBe('C999')
    expect(hits[before]!.body.text).toContain('?t=1m23s')
    expect(notificationMessage({ type: 'shared', shareId, url: BASE, title: 't', who: 'w', ts: '' })).toBeUndefined()
  })

  it('serves /e/ framable by Slack and /v/ not framable by others', async () => {
    const embed = await viewerGet(`/e/${shareId}`)
    expect(embed.status).toBe(200)
    expect(embed.headers['content-security-policy']).toContain('frame-ancestors *')
    const page = await viewerGet(`/v/${shareId}`)
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'self'")
    expect(page.headers['x-frame-options']).toBeUndefined()
    expect(embed.headers['x-frame-options']).toBeUndefined()
  })
})
