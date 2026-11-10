/**
 * The AppContext factory (types.ts): what an integration app is given on a public server, built over a data folder
 * with the same layout as a FormRec's. The relay uses it over the relay's data; the tunnel uses it over the app's.
 *  - lookup parses /v/ and /e/ links on the public origin and answers only what share privacy and the workspace's
 *    preview policy allow, as oEmbed does (a protected share with previews off is a plain link: no title, no picture,
 *    no video);
 *  - recent is the listed and link-privacy shares, newest first;
 *  - config is <data>/apps/<id>.json (the owner pushes it with a signed PUT /relay-api/apps/:id);
 *  - readState and writeState keep the app's own small files in <data>/apps/<id>/;
 *  - on() hears the server's share and engage events (the AppBus), and 'shared' when a recording is published.
 */
import { EventEmitter } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { readText } from '../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../store/library.js'
import { atomicWrite } from '../store/library.js'
import { Access, mayPreview, gateFor } from '../features/share/access.js'
import { mediaFiles } from '../features/share/content.js'
import { SHARE_ID, type Share } from '../features/share/model.js'
import { expired, findShare, listShares, readSettings } from '../features/share/store.js'
import { APPS } from './index.js'
import { APP_IDS, type AppContext, type AppEvent, type AppId, type AppShareInfo, type IntegrationApp } from './types.js'

/** Where a server announces what happened, for apps' on(). */
export class AppBus {
  private readonly emitter = new EventEmitter<{ event: [AppEvent] }>()

  on(listener: (event: AppEvent) => void): void {
    this.emitter.on('event', (event) => {
      try {
        listener(event)
      } catch {
        // listeners must not throw; one that does cannot stop the others
      }
    })
  }

  emit(event: AppEvent): void {
    this.emitter.emit('event', event)
  }
}

export interface AppContextOptions {
  library: Library
  dataDir: string
  /** The https origin the other product reaches this server at, without a trailing slash (a function when it is known late). */
  publicBase: string | (() => string)
  bus?: AppBus
  /** The apps this server runs (their fields give config its empty defaults); the list in index.ts by default. */
  apps?: readonly IntegrationApp[]
  fetch?: typeof fetch
  /**
   * Where this server listens on this computer (http://127.0.0.1:<port>), when its public address goes through a
   * tunnel: the app's own requests to its public origin (chapters, pictures) are made there directly, with the public
   * Host, instead of out through the internet and back.
   */
  localBase?: () => string | undefined
  now?: () => Date
  log?: (appId: AppId, message: string) => void
}

const STATE_NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/
const ConfigSchema = z.record(z.string(), z.string())

export function appsDir(dataDir: string): string {
  return path.join(dataDir, 'apps')
}

/** The shareId a /v/ or /e/ link on this origin names, or undefined. */
export function shareIdOf(link: string, publicBase: string): string | undefined {
  try {
    const url = new URL(link)
    if (url.host !== new URL(publicBase).host) return undefined
    const m = /^\/(?:v|e)\/([A-Za-z0-9_-]{22})\/?$/.exec(url.pathname)
    return m && SHARE_ID.test(m[1]!) ? m[1] : undefined
  } catch {
    return undefined
  }
}

export function createAppContext(o: AppContextOptions): AppContext {
  const now = o.now ?? ((): Date => new Date())
  const baseOf = (): string => (typeof o.publicBase === 'function' ? o.publicBase() : o.publicBase).replace(/\/+$/, '')
  const bus = o.bus ?? new AppBus()
  // Nobody has a cookie here: a share is "open" to an app only when no gate stands in front of it.
  const nobody = new Access(() => now().getTime())

  async function infoFor(recordingId: string, share: Share): Promise<AppShareInfo | undefined> {
    const rec = await o.library.get(recordingId).catch(() => undefined)
    if (!rec || expired(share, now())) return undefined
    const base = baseOf()
    const settings = await readSettings(o.dataDir)
    const preview = mayPreview(share, settings, now())
    const open = !gateFor(nobody, share, settings, {}, now())
    const files = await mediaFiles(o.library, rec)
    const shareBase = `${base}/s-api/${share.shareId}/media`
    return {
      url: `${base}/v/${share.shareId}`,
      shareId: share.shareId,
      embedUrl: `${base}/e/${share.shareId}`,
      preview,
      title: preview ? rec.title : 'A FormRec recording',
      summary: preview ? rec.summary.slice(0, 300) : '',
      durationMs: preview ? rec.durationMs : 0,
      width: preview ? (rec.viewport?.width ?? 1280) : 0,
      height: preview ? (rec.viewport?.height ?? 720) : 0,
      ...(preview && files.poster ? { posterUrl: `${shareBase}/poster` } : {}),
      ...(preview && files.gif ? { gifUrl: `${shareBase}/gif` } : {}),
      ...(preview ? { chapters: rec.chapters.map((c) => ({ title: c.title, atMs: c.startMs })) } : {}),
      ...(open && files.video ? { videoUrl: `${shareBase}/video` } : {}),
      createdAt: rec.createdAt,
    }
  }

  return {
    get publicBase() {
      return baseOf()
    },
    async lookup(link) {
      const shareId = shareIdOf(link, baseOf())
      const found = shareId ? await findShare(o.library, shareId) : undefined
      return found ? infoFor(found.recordingId, found.share) : undefined
    },
    async recent(limit) {
      const out: AppShareInfo[] = []
      for (const { recordingId, share } of await listShares(o.library)) {
        if (!(share.listed || share.privacy === 'link')) continue
        const info = await infoFor(recordingId, share)
        if (info) out.push(info)
        if (out.length >= Math.max(0, limit)) break
      }
      return out
    },
    async config(appId) {
      const fields = (o.apps ?? APPS).find((a) => a.id === appId)?.fields ?? []
      return { ...Object.fromEntries(fields.map((f) => [f.key, ''])), ...(await readAppConfig(o.dataDir, appId)) }
    },
    async readState<T>(appId: AppId, name: string, schema: z.ZodType<T>) {
      if (!STATE_NAME.test(name)) throw new Error(`not a state name: ${name}`)
      try {
        return schema.parse(JSON.parse(await readText(path.join(appsDir(o.dataDir), appId, `${name}.json`))))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    },
    async writeState<T>(appId: AppId, name: string, schema: z.ZodType<T>, value: T) {
      if (!STATE_NAME.test(name)) throw new Error(`not a state name: ${name}`)
      const dir = path.join(appsDir(o.dataDir), appId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await atomicWrite(path.join(dir, `${name}.json`), `${JSON.stringify(schema.parse(value))}\n`)
    },
    on: (listener) => bus.on(listener),
    fetch: (input, init) => {
      const local = o.localBase?.()
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : undefined
      const publicUrl = new URL(baseOf())
      if (!local || !target || !target.startsWith(`${publicUrl.origin}/`)) return (o.fetch ?? fetch)(input, init)
      const headers = new Headers(init?.headers)
      headers.set('Host', publicUrl.host)
      return (o.fetch ?? fetch)(`${local.replace(/\/+$/, '')}${target.slice(publicUrl.origin.length)}`, { ...init, headers })
    },
    now,
    log: o.log ?? ((appId, message) => process.stderr.write(`formrec: app ${appId}: ${message}\n`)),
  }
}

/** The fields saved for an app (only those set), or none. */
export async function readAppConfig(dataDir: string, appId: AppId): Promise<Record<string, string>> {
  return readText(path.join(appsDir(dataDir), `${appId}.json`)).then((t) => ConfigSchema.parse(JSON.parse(t)), () => ({}) as Record<string, string>)
}

/** Save an app's fields (the relay's PUT /relay-api/apps/:id). */
export async function saveAppConfig(dataDir: string, appId: AppId, config: Record<string, string>): Promise<void> {
  if (!APP_IDS.includes(appId)) throw new Error(`not an app: ${appId}`)
  await mkdir(appsDir(dataDir), { recursive: true, mode: 0o700 })
  await atomicWrite(path.join(appsDir(dataDir), `${appId}.json`), `${JSON.stringify(ConfigSchema.parse(config))}\n`)
}
