import { describe, expect, it } from 'vitest'
import { gitlabApp, MARKER } from '../src/apps/gitlab.js'
import { addShared, fakeFetch, json, PUBLIC, serveApp, sharedLibrary, testContext } from './apps-dev-support.js'

const API = 'https://gitlab.test/api/v4'
const CFG = { gitlab: { webhookToken: 'hook-secret', accessToken: 'glpat-abc', apiBase: API } }

async function hook(base: string, event: string, payload: unknown, token = 'hook-secret'): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'X-Gitlab-Event': event, 'X-Gitlab-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

function gitlab() {
  const bodies: string[] = []
  const f = fakeFetch((req) => {
    if (req.method === 'POST' && req.url === `${API}/projects/42/issues/3/notes`) {
      bodies.push(JSON.parse(req.body).body)
      return json(201, { id: 555 })
    }
    if (req.method === 'POST' && req.url === `${API}/projects/42/merge_requests/9/notes`) {
      bodies.push(JSON.parse(req.body).body)
      return json(201, { id: 556 })
    }
    if (req.method === 'PUT' && req.url === `${API}/projects/42/issues/3/notes/555`) {
      bodies.push(JSON.parse(req.body).body)
      return json(200, { id: 555 })
    }
    return undefined
  })
  return { ...f, bodies }
}

describe('gitlab app', () => {
  it('refuses a wrong or missing X-Gitlab-Token', async () => {
    const { lib } = await sharedLibrary()
    const gl = gitlab()
    const srv = await serveApp(gitlabApp, testContext(lib, { fetch: gl.fetch, config: CFG }))
    try {
      expect((await hook(srv.base, 'Note Hook', {}, 'wrong')).status).toBe(401)
      expect((await hook(srv.base, 'Note Hook', {}, '')).status).toBe(401)
      expect(gl.sent).toHaveLength(0)
    } finally {
      await srv.close()
    }
    const open = await serveApp(gitlabApp, testContext(lib, { fetch: gl.fetch, config: { gitlab: { webhookToken: '', accessToken: 'x' } } }))
    try {
      expect((await hook(open.base, 'Note Hook', {}, '')).status).toBe(401)
    } finally {
      await open.close()
    }
  })

  it('posts the MP4 inline for an ungated share, with chapters, on an issue comment; then updates the same note', async () => {
    const { lib, link } = await sharedLibrary()
    const gl = gitlab()
    const srv = await serveApp(gitlabApp, testContext(lib, { fetch: gl.fetch, config: CFG }))
    try {
      const note = { object_kind: 'note', project: { id: 42 }, object_attributes: { note: `repro: ${link}`, noteable_type: 'Issue' }, issue: { iid: 3 } }
      expect((await hook(srv.base, 'Note Hook', note)).body).toEqual({ result: 'created' })
      const req = gl.sent[0]!
      expect(req.headers['private-token']).toBe('glpat-abc')
      const body = gl.bodies[0]!
      expect(body.startsWith(MARKER)).toBe(true)
      expect(body).toContain(`![Checkout \\[flow\\] @​alice](${PUBLIC}/v/`)
      expect(body).toContain('/video.mp4)')
      expect(body).not.toContain('preview.gif')
      expect(body).toContain(`- [1:20 Pay](${link}?t=1m20s)`)

      const second = await addShared(lib, 'demo', 'Second one')
      const edit = { ...note, object_attributes: { note: `and ${second}`, noteable_type: 'Issue' } }
      expect((await hook(srv.base, 'Note Hook', edit)).body).toEqual({ result: 'updated' })
      expect(gl.sent[1]!.method).toBe('PUT')
      expect(gl.bodies[1]).toContain('Second one')

      const own = { ...note, object_attributes: { note: gl.bodies[0], noteable_type: 'Issue' } }
      expect((await hook(srv.base, 'Note Hook', own)).body).toEqual({ ignored: true })
    } finally {
      await srv.close()
    }
  })

  it('falls back to the GIF when the share has no video, and reads issue and merge request descriptions', async () => {
    const { lib, link } = await sharedLibrary()
    const gl = gitlab()
    const ctx = testContext(lib, { fetch: gl.fetch, config: CFG })
    const withoutVideo = { ...ctx, lookup: async (l: string) => ({ ...(await ctx.lookup(l))!, videoUrl: undefined }) }
    const srv = await serveApp(gitlabApp, withoutVideo)
    try {
      const mr = { object_kind: 'merge_request', project: { id: 42 }, object_attributes: { iid: 9, description: `Demo ${link}`, action: 'open' } }
      expect((await hook(srv.base, 'Merge Request Hook', mr)).body).toEqual({ result: 'created' })
      expect(gl.bodies[0]).toContain('/preview.gif)](' + link + ')')
      expect(gl.bodies[0]).not.toContain('/video.mp4')
      const issue = { object_kind: 'issue', project: { id: 42 }, object_attributes: { iid: 3, description: 'no links here', action: 'open' } }
      expect((await hook(srv.base, 'Issue Hook', issue)).body).toEqual({ ignored: true })
      const push = await hook(srv.base, 'Push Hook', { project: { id: 42 } })
      expect(push.body).toEqual({ ignored: true })
    } finally {
      await srv.close()
    }
  })
})
