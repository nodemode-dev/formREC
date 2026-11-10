import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { jiraApp } from '../src/apps/jira.js'
import { adfStrings, linksInIssue, shareLinks } from '../apps/jira/static/panel/find-links.js'
import { fakeFetch, parseYaml, PUBLIC, serveApp, sharedLibrary, testContext } from './apps-dev-support.js'

type M = {
  modules: { 'jira:issuePanel': { key: string; resource: string; resolver: { function: string }; title: string; icon: string }[]; function: { key: string; handler: string }[] }
  resources: { key: string; path: string }[]
  permissions: { scopes: string[]; external: { frames: string[]; fetch: { backend: string[] } } }
  app: { id: string; runtime: { name: string } }
}

describe('jira forge app', () => {
  it('has the issue panel module, a Custom UI resource, the read scope and the frame and fetch permissions', async () => {
    const m = parseYaml(await readFile('apps/jira/manifest.yml', 'utf8')) as unknown as M
    const panel = m.modules['jira:issuePanel'][0]!
    expect(panel.resource).toBe('panel')
    expect(panel.title).toBe('FormRec')
    expect(panel).not.toHaveProperty('render')
    const fn = m.modules.function.find((f) => f.key === panel.resolver.function)
    expect(fn?.handler).toBe('index.handler')
    expect(m.resources).toEqual([{ key: 'panel', path: 'static/panel/build' }])
    expect(m.permissions.scopes).toEqual(['read:jira-work'])
    expect(m.permissions.external.frames).toEqual(['https://formrec.example.com'])
    expect(m.permissions.external.fetch.backend).toEqual(['https://formrec.example.com'])
    expect(m.app.runtime.name).toMatch(/^nodejs\d+\.x$/)
    const build = JSON.parse(await readFile('apps/jira/static/panel/package.json', 'utf8'))
    expect(build.dependencies['@forge/bridge']).toBeDefined()
    expect(await readFile('apps/jira/static/panel/panel.js', 'utf8')).toContain('requestJira')
  })

  it('finds share links in ADF text, link marks and smart cards, once each, as embed URLs', () => {
    const id1 = 'abcdefghijklmnopqrstuv'
    const id2 = 'ABCDEFGHIJKLMNOPQRSTUV'
    const description = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: `watch https://f.example.com/v/${id1}?t=1m20s.` }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'here', marks: [{ type: 'link', attrs: { href: `https://f.example.com/e/${id2}` } }] }] },
        { type: 'blockCard', attrs: { url: `https://f.example.com/v/${id1}` } },
        { type: 'paragraph', content: [{ type: 'text', text: 'https://f.example.com/v/short' }] },
      ],
    }
    const comments = { comments: [{ body: { type: 'doc', content: [{ type: 'inlineCard', attrs: { url: `https://other.example.com/v/${id1}` } }] } }] }
    expect(adfStrings(description)).toHaveLength(5)
    expect(shareLinks(adfStrings(description))).toEqual([
      { id: id1, view: `https://f.example.com/v/${id1}`, embed: `https://f.example.com/e/${id1}?t=1m20s` },
      { id: id2, view: `https://f.example.com/v/${id2}`, embed: `https://f.example.com/e/${id2}` },
    ])
    expect(linksInIssue({ fields: { description } }, comments)).toHaveLength(2)
    expect(linksInIssue({}, undefined)).toEqual([])
  })

  it('answers the Forge function a share lookup with the shared secret, honouring privacy', async () => {
    const { lib, link } = await sharedLibrary()
    const ctx = testContext(lib, { fetch: fakeFetch(() => undefined).fetch, config: { jira: { secret: 's3cret' } } })
    const srv = await serveApp(jiraApp, ctx)
    const ask = async (body: unknown, token = 's3cret'): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${srv.base}/lookup`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    try {
      const ok = await ask({ link })
      expect(ok.status).toBe(200)
      expect(ok.body).toMatchObject({ preview: true, title: 'Checkout [flow] @alice', durationMs: 125_000, url: link, embedUrl: link.replace('/v/', '/e/') })
      expect(ok.body.chapters).toEqual([{ title: 'Intro', atMs: 0 }, { title: 'Pay', atMs: 80_500 }])
      expect((await ask({ link }, 'wrong')).status).toBe(401)
      expect((await ask({ link: `${PUBLIC}/v/zzzzzzzzzzzzzzzzzzzzzz` })).status).toBe(404)
      expect((await ask({ nope: 1 })).status).toBe(400)
    } finally {
      await srv.close()
    }
  })
})
