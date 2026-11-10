/**
 * Shared by the apps-dev-*.test.ts files: an AppContext built over a temp FormRec data folder with the share
 * feature's store functions (the relay's context.ts is another agent's work), a recording fetch fake, a real HTTP
 * server that hands requests to an app's handle(), and a reader for the YAML subset a Forge manifest uses.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import { Library } from '../src/store/library.js'
import { findShare, readSettings, saveShare } from '../src/features/share/store.js'
import type { AppContext, AppId, AppShareInfo, IntegrationApp } from '../src/apps/types.js'
import type { DevShareInfo } from '../src/apps/dev-common.js'
import { tempDir } from './helpers.js'

export const PUBLIC = 'https://formrec.example.com'
export const NOW = new Date('2026-11-10T12:00:00.000Z')

export interface Sent {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

/** A recording with chapters, shared. Returns the library and the share's link. */
export async function sharedLibrary(input: Parameters<typeof saveShare>[2] = {}): Promise<{ lib: Library; shareId: string; link: string }> {
  const lib = new Library(await tempDir('formrec-appdev-'))
  await lib.prepare('tour')
  await writeFile(path.join(lib.folder('tour'), 'video.webm'), Buffer.from('video'))
  await lib.save({
    formrec: 1,
    id: 'tour',
    title: 'Checkout [flow] @alice',
    summary: 'How the checkout works',
    source: 'agent',
    createdAt: '2026-11-01T10:00:00.000Z',
    mode: 'walkthrough',
    video: 'video.webm',
    durationMs: 125_000,
    chapters: [
      { stepId: 'a', title: 'Intro', say: 'Welcome', startMs: 0, endMs: 60_000, code: [] },
      { stepId: 'b', title: 'Pay', say: 'Paying', startMs: 80_500, endMs: 125_000, code: [] },
    ],
  })
  const share = await saveShare(lib, 'tour', input, 'person')
  return { lib, shareId: share.shareId, link: `${PUBLIC}/v/${share.shareId}` }
}

/** A second shared recording in the same library. */
export async function addShared(lib: Library, id: string, title: string): Promise<string> {
  await lib.prepare(id)
  await lib.save({
    formrec: 1, id, title, summary: '', source: 'agent', createdAt: '2026-11-02T10:00:00.000Z', mode: 'walkthrough', durationMs: 30_000,
    chapters: [{ stepId: 'a', title: 'Only step', say: 'Hi', startMs: 0, endMs: 30_000, code: [] }],
  })
  const share = await saveShare(lib, id, {}, 'person')
  return `${PUBLIC}/v/${share.shareId}`
}

/** What a real context gives apps, over the temp data folder. */
export function testContext(
  lib: Library,
  opts: { config?: Partial<Record<AppId, Record<string, string>>>; fetch: typeof fetch; now?: Date },
): AppContext & { logs: string[] } {
  const logs: string[] = []
  const stateFile = (appId: string, name: string): string => path.join(lib.dataDir, 'apps', `${appId}-${name}.json`)
  const lookup = async (link: string): Promise<AppShareInfo | undefined> => {
    let u: URL
    try {
      u = new URL(link)
    } catch {
      return undefined
    }
    const m = /^\/[ve]\/([A-Za-z0-9_-]{22})$/.exec(u.pathname)
    if (u.origin !== PUBLIC || !m) return undefined
    const found = await findShare(lib, m[1]!)
    if (!found) return undefined
    const rec = await lib.get(found.recordingId)
    if (!rec) return undefined
    const settings = await readSettings(lib.dataDir)
    const open = found.share.privacy === 'link'
    const preview = open || settings.policy.privatePreview
    const info: DevShareInfo = {
      url: `${PUBLIC}/v/${m[1]}`,
      shareId: m[1]!,
      embedUrl: `${PUBLIC}/e/${m[1]}`,
      preview,
      title: preview ? rec.title : '',
      summary: preview ? rec.summary ?? '' : '',
      durationMs: rec.durationMs,
      width: 1280,
      height: 720,
      createdAt: rec.createdAt,
      ...(preview ? { posterUrl: `${PUBLIC}/v/${m[1]}/poster.png`, gifUrl: `${PUBLIC}/v/${m[1]}/preview.gif`, chapters: rec.chapters.map((c) => ({ title: c.title, atMs: c.startMs })) } : {}),
      ...(open ? { videoUrl: `${PUBLIC}/v/${m[1]}/video.mp4` } : {}),
    }
    return info
  }
  return {
    publicBase: PUBLIC,
    lookup,
    recent: async () => [],
    config: async (id) => ({ ...(opts.config?.[id] ?? {}) }),
    async readState<T>(appId: AppId, name: string, schema: z.ZodType<T>): Promise<T | undefined> {
      try {
        return schema.parse(JSON.parse(await readFile(stateFile(appId, name), 'utf8')))
      } catch {
        return undefined
      }
    },
    async writeState<T>(appId: AppId, name: string, schema: z.ZodType<T>, value: T): Promise<void> {
      await mkdir(path.join(lib.dataDir, 'apps'), { recursive: true })
      await writeFile(stateFile(appId, name), JSON.stringify(schema.parse(value)))
    },
    on: () => undefined,
    fetch: opts.fetch,
    now: () => opts.now ?? NOW,
    log: (_id, message) => logs.push(message),
    logs,
  }
}

/** A fetch fake that records every request and answers with the route function's Response. */
export function fakeFetch(route: (req: Sent) => Response | undefined): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = []
  const f = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v))
    const req: Sent = { url: String(input), method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : '' }
    sent.push(req)
    return route(req) ?? new Response('not found', { status: 404 })
  }) as typeof fetch
  return { fetch: f, sent }
}

export const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A real server on port 0 that gives /apps/<id>/... to the app, as the public server does. */
export async function serveApp(app: IntegrationApp, ctx: AppContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const parts = url.pathname.split('/').filter(Boolean)
    void app
      .handle!(req, res, parts.slice(2), url, ctx)
      .then((done) => {
        if (!done) {
          res.writeHead(404)
          res.end()
        }
      })
      .catch(() => {
        res.writeHead(500)
        res.end()
      })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apps/${app.id}`
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) }
}

type Yaml = string | number | boolean | null | Yaml[] | { [k: string]: Yaml }

/** Block-style YAML as Forge manifests write it: maps, lists of scalars or maps, scalars, # comments. */
export function parseYaml(text: string): Yaml {
  const lines = text
    .split('\n')
    .map((l) => l.replace(/^(\s*)#.*$/, '').replace(/\s+#.*$/, '').trimEnd())
    .filter((l) => l.trim() !== '')
    .map((l) => ({ indent: l.length - l.trimStart().length, text: l.trim() }))
  let i = 0
  const scalar = (v: string): Yaml => {
    const s = v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
    if (/^-?\d+$/.test(s) && s === v) return Number(s)
    return s === 'true' ? true : s === 'false' ? false : s
  }
  function block(indent: number): Yaml {
    if (lines[i]?.text.startsWith('- ')) return list(indent)
    const out: { [k: string]: Yaml } = {}
    while (i < lines.length && lines[i]!.indent === indent && !lines[i]!.text.startsWith('- ')) {
      const m = /^(.+?):(?:\s+(.*))?$/.exec(lines[i]!.text)!
      i++
      if (m[2] !== undefined && m[2] !== '') out[m[1]!] = scalar(m[2])
      else if (i < lines.length && (lines[i]!.indent > indent || (lines[i]!.indent === indent && lines[i]!.text.startsWith('- ')))) out[m[1]!] = block(lines[i]!.indent)
      else out[m[1]!] = null
    }
    return out
  }
  function list(indent: number): Yaml {
    const out: Yaml[] = []
    while (i < lines.length && lines[i]!.indent === indent && lines[i]!.text.startsWith('- ')) {
      const rest = lines[i]!.text.slice(2)
      if (/^[^:"']+:(\s|$)/.test(rest)) {
        lines[i] = { indent: indent + 2, text: rest }
        out.push(block(indent + 2))
      } else {
        out.push(scalar(rest))
        i++
      }
    }
    return out
  }
  return block(lines[0]?.indent ?? 0)
}
