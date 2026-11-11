/**
 * The apps host for a public server that runs on the owner's own computer (the tunnel): the same /apps/<id>/ mount and
 * the same AppContext the relay gives (context.ts), over the app's data folder, with the AppBus fed by the local share
 * and engage events instead of the relay's journal. Pass `before` to PublicShareServer; call start() when the server
 * listens and stop() when it closes.
 *  - 'shared' when a recording is first shared (share's shareNews);
 *  - 'viewed' for a view, a progress mark and the end of a play (who is the verified email, detail "NN%");
 *  - 'commented', 'replied' and 'reacted' from a viewer's write to the share's engage routes, found by comparing the
 *    recording's engage.json before and after, as the relay does.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EngageStore } from '../features/engage/store.js'
import type { ShareEvent } from '../features/share/model.js'
import { findShare, getShare, shareNews } from '../features/share/store.js'
import { diffAgainst, snapshotOf } from '../relay/merge.js'
import { serveBrand } from '../server/http.js'
import type { Library } from '../store/library.js'
import { viewedNews } from '../relay/changes.js'
import { AppBus, createAppContext } from './context.js'
import { APPS } from './index.js'
import type { AppContext, AppEvent, IntegrationApp } from './types.js'

export interface AppsHostOptions {
  library: Library
  dataDir: string
  engage: EngageStore
  /** The client folder, whose brand marks /brand/<file> serves (the Linear app's iconUrl). */
  webDir: string
  /** The public https origin (a function: the tunnel's link is known late). */
  publicBase: () => string
  /** The loopback address this server listens on, for the apps' requests to their own public origin. */
  localBase?: () => string | undefined
  apps?: readonly IntegrationApp[]
  fetch?: typeof fetch
  now?: () => Date
  log?: (message: string) => void
}

export interface AppsHost {
  context: AppContext
  bus: AppBus
  before(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>
  start(): void
  stop(): void
}

function sendNotFound(res: ServerResponse): true {
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify({ error: 'not found' }))
  return true
}

export function createAppsHost(o: AppsHostOptions): AppsHost {
  const now = o.now ?? ((): Date => new Date())
  const apps = o.apps ?? APPS
  const log = o.log ?? ((m: string) => process.stderr.write(`formrec: ${m}\n`))
  const bus = new AppBus()
  const context = createAppContext({ library: o.library, dataDir: o.dataDir, publicBase: o.publicBase, localBase: o.localBase, bus, apps, fetch: o.fetch, now, log: (id, m) => log(`app ${id}: ${m}`) })
  let started = false
  let detach: (() => void) | undefined

  async function announce(recordingId: string, rest: Pick<AppEvent, 'type' | 'who' | 'detail' | 'atMs'>): Promise<void> {
    const rec = await o.library.get(recordingId).catch(() => undefined)
    const share = rec ? await getShare(o.library, recordingId).catch(() => undefined) : undefined
    if (!rec || !share) return
    bus.emit({ ...rest, shareId: share.shareId, url: `${o.publicBase().replace(/\/+$/, '')}/v/${share.shareId}`, title: rec.title, ts: now().toISOString() })
  }

  const onShared = (dataDir: string, recordingId: string, _share: unknown, created: boolean): void => {
    if (dataDir === o.dataDir && created) void announce(recordingId, { type: 'shared', who: 'FormRec' }).catch(() => undefined)
  }
  const onEvent = (dataDir: string, recordingId: string, event: ShareEvent): void => {
    if (dataDir !== o.dataDir) return
    const news = viewedNews(recordingId, event)
    if (news) void announce(recordingId, news).catch(() => undefined)
  }

  /** Remember engage.json before a viewer's write and announce what the write added once it finished. */
  async function watchViewerWrite(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const parts = url.pathname.split('/').filter(Boolean)
    if (method === 'GET' || method === 'HEAD' || parts[0] !== 's-api' || parts[2] !== 'engage' || !parts[1]) return
    const found = await findShare(o.library, parts[1]).catch(() => undefined)
    if (!found) return
    const before = snapshotOf(await o.engage.read(found.recordingId))
    res.on('finish', () => {
      void (async () => {
        const diff = diffAgainst(await o.engage.read(found.recordingId), before, now().toISOString())
        for (const c of diff.comments) await announce(found.recordingId, { type: c.reply ? 'replied' : 'commented', who: c.authorName, detail: c.text, atMs: c.atMs })
        for (const r of diff.reactions) await announce(found.recordingId, { type: 'reacted', who: r.authorName, detail: r.kind, atMs: r.atMs })
      })().catch(() => undefined)
    })
  }

  return {
    context,
    bus,
    async before(req, res, url) {
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts[0] === 'apps' && parts.length >= 2) {
        const app = apps.find((a) => a.id === parts[1])
        if (!app?.handle) return sendNotFound(res)
        try {
          if (!(await app.handle(req, res, parts.slice(2), url, context))) sendNotFound(res)
        } catch {
          if (res.headersSent) res.destroy()
          else res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'something went wrong' }))
        }
        return true
      }
      if (parts[0] === 'brand' && req.method === 'GET') {
        await serveBrand(req, res, o.webDir, parts)
        return true
      }
      await watchViewerWrite(req, res, url).catch(() => undefined)
      return false
    },
    start() {
      if (detach) return
      shareNews.on('shared', onShared)
      shareNews.on('event', onEvent)
      detach = () => {
        shareNews.off('shared', onShared)
        shareNews.off('event', onEvent)
      }
      if (!started) {
        started = true
        for (const app of apps) app.start?.(context)
      }
    },
    stop() {
      detach?.()
      detach = undefined
    },
  }
}
