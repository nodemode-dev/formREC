/**
 * The relay: FormRec as a public share server. `formrec relay` runs one PublicShareServer on 0.0.0.0 (plain HTTP behind
 * the host's TLS) over a relay data folder with the same layout as a FormRec data folder, so share's code serves it
 * unchanged: the Library with only pushed, shared recordings, the share index, the workspace policy, branding and
 * people the owner pushed, and engage's store. In front of the share routes: /relay-api/* for installs (api.ts) and
 * /apps/<id>/* for the integration apps (src/apps), /sdk/* for the recorder SDK (recsdk/server.ts) and /scim/v2/* for an
 * identity provider's SCIM provisioning (scim/server.ts; SSO sign-in is the viewer sign-in in share/viewer-auth.ts). Also the agent
 * door: an OAuth 2.1 authorization server (oauth.ts) and Streamable HTTP MCP at /mcp and the owner's /mcp/bridge
 * (remote.ts). Nothing here copies share page code. With FORMREC_RELAY_SEAL_KEY every file the relay keeps is sealed at
 * rest (media in chunks, everything else through store/sealed.ts); without it nothing on disk changes.
 */
import type { IncomingMessage } from 'node:http'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { AppBus, createAppContext } from '../apps/context.js'
import { APPS } from '../apps/index.js'
import type { AppContext, AppEvent, IntegrationApp } from '../apps/types.js'
import { defaultWebDir, serveBrand } from '../server/http.js'
import { setFileOpener } from '../server/files.js'
import { Library } from '../store/library.js'
import { openSmall, readText, sealTree, setJsonSealer } from '../store/sealed.js'
import { isMedia } from './allow.js'
import { EngageStore } from '../features/engage/store.js'
import { Access } from '../features/share/access.js'
import { PublicShareServer } from '../features/share/listener.js'
import { findShare, getShare, shareNews } from '../features/share/store.js'
import { mailer, type AuthDeps } from '../features/share/viewer-auth.js'
import { systemResolver, type ResolveTxt } from '../features/sso/verify.js'
import { ScimServer } from './scim/server.js'
import { version } from '../version.js'
import { relayApi } from './api.js'
import { RelayAuth } from './auth.js'
import { BridgeHub, readBridgeConfig } from './bridge.js'
import { Capture, Journal, type News } from './changes.js'
import { OAuthServer } from './oauth.js'
import { OAuthStore } from './oauth-store.js'
import { Remote } from './remote.js'
import { openSealed, parseSealKey } from './seal.js'
import { RecSdk } from './recsdk/server.js'
import { RelayStore } from './store.js'

export interface RelayOptions {
  dataDir: string
  port: number
  host?: string
  /** The public https origin (FORMREC_RELAY_URL); without one, http://localhost:<port>. */
  publicUrl?: string
  webDir?: string
  /** FORMREC_RELAY_SEAL_KEY: 32 bytes, base64. */
  sealKey?: string
  /** FORMREC_RELAY_TRUST_PROXY=1: the last X-Forwarded-For hop is the viewer's address. */
  trustProxy?: boolean
  now?: () => Date
  apps?: readonly IntegrationApp[]
  fetch?: typeof fetch
  log?: (message: string) => void
  /** Viewer sign-in hooks (the fetch toward OpenID providers, the mail sender); tests pass fakes, the relay the real ones. */
  viewerAuth?: AuthDeps['viewerAuth']
  /** The DNS TXT lookup that proves a domain (src/features/sso/verify.ts); tests pass a fake, the relay node:dns/promises. */
  resolveTxt?: ResolveTxt
  /** The size at which the changes journal is compacted (default 64 MiB; tests set a small one). */
  journalCap?: number
}

export interface Relay {
  port: number
  dataDir: string
  url(): string
  auth: RelayAuth
  /** The authorization server's clients, grants and tokens (remote agents). */
  oauth: OAuthStore
  library: Library
  engage: EngageStore
  bus: AppBus
  appContext: AppContext
  /** The enrollment code a first start made (printed once), if any. */
  firstCode?: { code: string; expiresAt: string }
  close(): Promise<void>
}

/** The viewer's address: the last X-Forwarded-For hop, only when the operator says a trusted proxy sets it. */
export function forwardedIp(req: IncomingMessage, trust: boolean): string | undefined {
  if (!trust) return undefined
  const header = req.headers['x-forwarded-for']
  const hops = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((h) => h.trim()).filter(Boolean)
  return hops.at(-1)
}

export async function startRelay(o: RelayOptions): Promise<Relay> {
  const now = o.now ?? ((): Date => new Date())
  const log = o.log ?? ((m: string) => process.stderr.write(`formrec relay: ${m}\n`))
  await mkdir(path.join(o.dataDir, 'relay'), { recursive: true, mode: 0o700 })
  const sealKey = o.sealKey ? parseSealKey(o.sealKey) : undefined
  // One seam for everything the relay keeps (store/sealed.ts): from here every file under the data folder is written
  // sealed, and the plain files an earlier run (or no key yet) left are sealed in place before anything reads them.
  setJsonSealer(o.dataDir, sealKey)
  if (sealKey) {
    // The first file every relay writes opens or the key is not the one this folder was sealed with.
    await readText(path.join(o.dataDir, 'relay', 'auth.json')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      setJsonSealer(o.dataDir, undefined)
      throw new Error('FORMREC_RELAY_SEAL_KEY does not open the sealed files in this data folder (is it the key it was sealed with?)')
    })
    const sealed = await sealTree(o.dataDir, isMedia, (dir) => /[\\/]relay[\\/](sdk[\\/])?staging$/.test(dir))
    if (sealed > 0) (o.log ?? ((m: string) => process.stderr.write(`formrec relay: ${m}\n`)))(`sealed ${sealed} plain files in place`)
  }
  const library = new Library(o.dataDir)
  const access = new Access(() => now().getTime())
  const engage = new EngageStore(library, o.dataDir, now)
  const bus = new AppBus()
  const apps = o.apps ?? APPS
  let port = o.port
  const origin = (): string => (o.publicUrl ?? `http://localhost:${port}`).replace(/\/+$/, '')
  // The origin is read when links are made, after the port is known.
  const appContext = createAppContext({ library, dataDir: o.dataDir, publicBase: origin, bus, apps, fetch: o.fetch, now, log: (id, m) => log(`app ${id}: ${m}`) })

  async function news(n: Omit<News, 'type'> & { type: AppEvent['type'] }): Promise<void> {
    const share = await getShare(library, n.recordingId).catch(() => undefined)
    const rec = share ? await library.get(n.recordingId).catch(() => undefined) : undefined
    if (!share || !rec) return
    bus.emit({ type: n.type, shareId: share.shareId, url: `${origin()}/v/${share.shareId}`, title: rec.title, who: n.who, detail: n.detail, atMs: n.atMs, ts: now().toISOString() })
  }
  const journal = new Journal(o.dataDir, now, { cap: o.journalCap, activeKeys: async () => (await auth.keys()).filter((k) => !k.revokedAt).map((k) => k.keyId) })
  const capture = new Capture(library, engage, journal, o.dataDir, now, (n) => void news(n).catch(() => undefined))
  const store = new RelayStore(library, o.dataDir, capture, sealKey, now)
  const auth = new RelayAuth(o.dataDir, now)
  const clientIp = (req: IncomingMessage): string => forwardedIp(req, o.trustProxy === true) ?? req.socket.remoteAddress ?? 'unknown'
  const webDir = o.webDir ?? defaultWebDir()
  const sdk = new RecSdk({
    dataDir: o.dataDir, library, webDir, origin, access, journal, clientIp, sealKey, now,
    announceShared: (id) => void news({ type: 'shared', recordingId: id, who: 'FormRec' }).catch(() => undefined),
  })
  const viewerAuth = o.viewerAuth ?? (o.fetch ? { fetch: o.fetch } : undefined)
  const oauthStore = new OAuthStore(o.dataDir, now)
  const authDeps: AuthDeps = { library, dataDir: o.dataDir, webDir, now, access, viewerAuth }
  const oauth = new OAuthServer({ store: oauthStore, auth: authDeps, origin, bridge: { config: () => readBridgeConfig(o.dataDir) }, clientIp })
  const remote = new Remote({
    dataDir: o.dataDir, oauth, store: oauthStore, hub: new BridgeHub(() => now().getTime()), version: version(), clientIp, now,
    tools: { library, dataDir: o.dataDir, engage, access, now, origin, afterWrite: (id) => capture.afterViewer(id) },
  })
  const scim = new ScimServer({ dataDir: o.dataDir, origin, access, clientIp, now })
  const api = relayApi({
    dataDir: o.dataDir, auth, store, capture, engage, access, sealed: Boolean(sealKey), clientIp, apps, appContext, sdk, remote,
    sso: { dataDir: o.dataDir, now, origin, resolveTxt: o.resolveTxt ?? systemResolver, mail: mailer({ viewerAuth }), fetch: viewerAuth?.fetch ?? fetch },
    announceShared: (id) => void news({ type: 'shared', recordingId: id, who: 'FormRec' }).catch(() => undefined),
  })

  // The relay's own news: view events (share), call-to-action clicks (engage notifications).
  const onEvent = (dataDir: string, recordingId: string, event: Parameters<Capture['view']>[1]): void => {
    if (dataDir === o.dataDir) void capture.view(recordingId, event).catch(() => undefined)
  }
  shareNews.on('event', onEvent)
  const onNotify = (n: { kind: string; recordingId?: string; title: string; body: string }): void => {
    if (n.kind === 'cta-click') void capture.ctaClick(n.recordingId, n.title, n.body).catch(() => undefined)
  }
  engage.events.on('notification', onNotify)

  const server = new PublicShareServer(
    { library, dataDir: o.dataDir, webDir, access, now, engage, hardened: true, readOnlyWorkspace: true, viewerAuth, clientIp: (req) => forwardedIp(req, o.trustProxy === true) },
    {
      origin,
      async before(req, res, url) {
        if ((await oauth.handle(req, res, url)) || (await remote.handle(req, res, url))) return true
        if (await api(req, res, url)) return true
        if (await scim.handle(req, res, url)) return true
        if (await sdk.handle(req, res, url)) return true
        const parts = url.pathname.split('/').filter(Boolean)
        if (parts[0] === 'brand' && req.method === 'GET') {
          await serveBrand(req, res, webDir, parts)
          return true
        }
        watchViewerWrites(req, res, url)
        return false
      },
    },
  )

  /** After a viewer's write finishes, compare engage.json with what was last seen (changes.ts). */
  function watchViewerWrites(req: IncomingMessage, res: import('node:http').ServerResponse, url: URL): void {
    const method = req.method ?? 'GET'
    if (method === 'GET' || method === 'HEAD') return
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] === 's-api' && parts[2] === 'engage') {
      const shareId = parts[1]!
      res.on('finish', () => {
        void (async () => {
          const found = await findShare(library, shareId)
          if (found) await capture.afterViewer(found.recordingId)
        })().catch(() => undefined)
      })
    } else if (parts[0] === 'r' && method === 'POST') {
      res.on('finish', () => void capture.afterRequest().catch(() => undefined))
    }
  }

  const firstCode = await auth.firstStart().catch((error: unknown) => {
    shareNews.off('event', onEvent)
    engage.events.off('notification', onNotify)
    setJsonSealer(o.dataDir, undefined)
    throw error
  })
  setFileOpener(async (file) => (await openSealed(file, sealKey)) ?? (await openSmall(file)))
  const status = await server.start(o.host ?? '0.0.0.0', o.port)
  port = status.port ?? o.port
  for (const app of apps) app.start?.(appContext)
  if (firstCode) log(`enrollment code ${firstCode.code} (single use, expires ${firstCode.expiresAt}); run "formrec relay enroll" for another`)
  log(`listening on ${o.host ?? '0.0.0.0'}:${port}, public address ${origin()}${sealKey ? ', media sealed at rest' : ''}`)
  return {
    port, dataDir: o.dataDir, url: origin, auth, oauth: oauthStore, library, engage, bus, appContext, firstCode,
    async close() {
      await remote.close()
      shareNews.off('event', onEvent)
      engage.events.off('notification', onNotify)
      setFileOpener(undefined)
      await server.stop()
      setJsonSealer(o.dataDir, undefined)
    },
  }
}
