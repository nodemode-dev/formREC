/**
 * Apps crossed with share: a link in a webhook payload is looked up in a temp FormRec data folder (the share's real
 * privacy), and what each app posts honours it. A share that is not open to anyone with the link (password) and whose
 * workspace hides previews posts only the link; the same recording with an open link posts the picture, title and
 * chapters.
 */
import { describe, expect, it } from 'vitest'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { githubApp } from '../src/apps/github.js'
import { gitlabApp } from '../src/apps/gitlab.js'
import { jiraApp } from '../src/apps/jira.js'
import { fakeFetch, json, NOW, PUBLIC, serveApp, sharedLibrary, testContext } from './apps-dev-support.js'

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const GH = 'https://gh.test'
const GL = 'https://gl.test/api/v4'

async function githubComment(lib: Awaited<ReturnType<typeof sharedLibrary>>['lib'], link: string): Promise<string> {
  let body = ''
  const f = fakeFetch((req) => {
    if (req.url.endsWith('/access_tokens')) return json(201, { token: 'ghs_x', expires_at: new Date(NOW.getTime() + 3_600_000).toISOString() })
    if (req.url.endsWith('/comments')) {
      body = JSON.parse(req.body).body
      return json(201, { id: 1 })
    }
    return undefined
  })
  const ctx = testContext(lib, { fetch: f.fetch, config: { github: { appId: 'cross', privateKey: PEM, webhookSecret: 's', apiBase: GH } } })
  const srv = await serveApp(githubApp, ctx)
  try {
    const raw = JSON.stringify({ action: 'opened', installation: { id: 1 }, repository: { full_name: 'a/b' }, sender: { type: 'User' }, issue: { number: 1, body: `look ${link}` } })
    const res = await fetch(`${srv.base}/webhook`, { method: 'POST', headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', 's').update(raw).digest('hex')}` }, body: raw })
    expect(res.status).toBe(200)
  } finally {
    await srv.close()
  }
  return body
}

describe('apps and share together', () => {
  it('GitHub: a protected share with hidden previews posts only the link; an open share posts the preview', async () => {
    const open = await sharedLibrary()
    const openBody = await githubComment(open.lib, open.link)
    expect(openBody).toContain('Checkout')
    expect(openBody).toContain('preview.gif')
    expect(openBody).toContain('Intro')

    const protectedShare = await sharedLibrary({ privacy: 'password', password: 'correct horse battery staple' })
    const body = await githubComment(protectedShare.lib, protectedShare.link)
    expect(body.split('\n').filter((l) => l !== '')).toEqual(['<!-- formrec-preview -->', protectedShare.link])
    for (const secret of ['Checkout', 'preview.gif', 'How the checkout works', 'Intro', 'poster']) expect(body).not.toContain(secret)
  })

  it('GitLab: a protected share posts only its link and never the MP4', async () => {
    const protectedShare = await sharedLibrary({ privacy: 'password', password: 'correct horse battery staple' })
    const bodies: string[] = []
    const f = fakeFetch((req) => {
      bodies.push(JSON.parse(req.body).body)
      return json(201, { id: 1 })
    })
    const ctx = testContext(protectedShare.lib, { fetch: f.fetch, config: { gitlab: { webhookToken: 't', accessToken: 'p', apiBase: GL } } })
    const srv = await serveApp(gitlabApp, ctx)
    try {
      const payload = { project: { id: 1 }, object_attributes: { iid: 2, description: protectedShare.link } }
      const res = await fetch(`${srv.base}/webhook`, { method: 'POST', headers: { 'X-Gitlab-Token': 't', 'X-Gitlab-Event': 'Issue Hook' }, body: JSON.stringify(payload) })
      expect(res.status).toBe(200)
    } finally {
      await srv.close()
    }
    expect(bodies[0]!.split('\n').filter((l) => l !== '')).toEqual(['<!-- formrec-preview -->', protectedShare.link])
  })

  it('Jira: the lookup for a protected share hides title and chapters', async () => {
    const protectedShare = await sharedLibrary({ privacy: 'password', password: 'correct horse battery staple' })
    const ctx = testContext(protectedShare.lib, { fetch: fakeFetch(() => undefined).fetch, config: { jira: { secret: 'k' } } })
    const srv = await serveApp(jiraApp, ctx)
    try {
      const res = await fetch(`${srv.base}/lookup`, { method: 'POST', headers: { Authorization: 'Bearer k' }, body: JSON.stringify({ link: protectedShare.link }) })
      expect(await res.json()).toEqual({ preview: false, url: protectedShare.link, embedUrl: `${PUBLIC}/e/${protectedShare.shareId}` })
    } finally {
      await srv.close()
    }
  })

  it('a link to a share that was stopped is skipped', async () => {
    const { lib } = await sharedLibrary()
    const body = await githubComment(lib, `${PUBLIC}/v/zzzzzzzzzzzzzzzzzzzzzz`)
    expect(body).toBe('')
  })
})
