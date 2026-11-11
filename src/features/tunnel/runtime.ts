/**
 * The tunnel's live parts for one app: the public share server on 127.0.0.1 (port 8776; the same share page code as
 * the LAN listener, hardened for the internet), the supervised tunnel child that reaches it, and the settings.
 *
 * Only the tunnel connects to the origin (it listens on loopback), so the viewer's address comes from what the tunnel
 * adds: CF-Connecting-IP (Cloudflare), else the last X-Forwarded-For hop (Tailscale Funnel, ngrok). Both are trusted
 * for that reason alone and only here.
 */
import { isIP } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { FeatureContext } from '../types.js'
import { createAppsHost, type AppsHost } from '../../apps/host.js'
import { engageStore } from '../engage/index.js'
import { listenerDepsFor, runtimeFor as shareRuntime } from '../share/runtime.js'
import { PublicShareServer } from '../share/listener.js'
import { downloadCloudflared, findCloudflared, version } from './binary.js'
import { installHelp, planFor, SettingsSchema, TUNNEL_PORT, type Settings } from './model.js'
import { clearToken, hasToken, readSettings, readToken, saveToken, writeSettings } from './store.js'
import { Supervisor, type Backoff, type SupervisorStatus } from './supervisor.js'

export interface TunnelStatus extends SupervisorStatus {
  provider: Settings['provider']
  /** The person wants it on: it starts again at app start. */
  on: boolean
  cloudflared: { found: boolean; path?: string; version?: string }
  hasToken: boolean
  port?: number
  install: { os: string; steps: string[] }
  /** Said in the UI: a quick tunnel's link changes on every start. */
  linkChanges: boolean
}

export interface TunnelOptions {
  /** The origin's loopback port (8776; 0 in tests). */
  port?: number
  backoff?: Backoff
  /** For tests: the fetch the cloudflared download uses. */
  fetch?: typeof fetch
}

export class TunnelRuntime {
  readonly server: PublicShareServer
  readonly apps: AppsHost
  private readonly supervisor: Supervisor
  private port: number | undefined
  private readonly requested: number

  constructor(private readonly ctx: Pick<FeatureContext, 'library' | 'dataDir' | 'webDir' | 'now'>, private readonly options: TunnelOptions = {}) {
    this.requested = options.port ?? Number(process.env['FORMREC_TUNNEL_PORT'] ?? TUNNEL_PORT)
    const deps = { ...listenerDepsFor(ctx, shareRuntime(ctx).access), hardened: true, clientIp }
    const origin = (): string => this.supervisor.status().url ?? `http://127.0.0.1:${this.port ?? this.requested}`
    // The integration apps answer /apps/<id>/ here too, over this computer's data, so they work with no relay.
    this.apps = createAppsHost({ library: ctx.library, dataDir: ctx.dataDir, engage: engageStore(ctx as FeatureContext), webDir: ctx.webDir, publicBase: origin, localBase: () => (this.port ? `http://127.0.0.1:${this.port}` : undefined), now: ctx.now })
    this.server = new PublicShareServer(deps, { origin, before: (req, res, url) => this.apps.before(req, res, url) })
    this.supervisor = new Supervisor({
      dataDir: ctx.dataDir,
      backoff: options.backoff,
      plan: async () => {
        const settings = await readSettings(ctx.dataDir)
        const cloudflared = settings.provider === 'custom' ? undefined : await findCloudflared(ctx.dataDir)
        const token = settings.provider === 'named' ? await readToken(ctx.dataDir) : undefined
        return { settings, plan: planFor(settings, { cloudflared, port: this.port!, token }) }
      },
    })
  }

  async status(): Promise<TunnelStatus> {
    const settings = await readSettings(this.ctx.dataDir)
    const found = await findCloudflared(this.ctx.dataDir)
    const s = this.supervisor.status()
    return {
      ...s,
      provider: settings.provider,
      on: settings.on,
      cloudflared: found ? { found: true, path: found, version: await version(found) } : { found: false },
      hasToken: await hasToken(this.ctx.dataDir),
      port: this.port,
      install: installHelp(process.platform),
      linkChanges: settings.provider === 'quick',
    }
  }

  /** The origin listens; the child starts. Returns once the child was launched (see wait for the URL). */
  async start(): Promise<SupervisorStatus> {
    const settings = await readSettings(this.ctx.dataDir)
    await this.listen(settings)
    const s = await this.supervisor.start()
    if (s.state !== 'error') await writeSettings(this.ctx.dataDir, { ...settings, on: true })
    else await this.closeServer()
    return this.supervisor.status()
  }

  /** The person turns it off: it stays off at the next app start. */
  async stop(): Promise<void> {
    await this.supervisor.stop()
    await this.closeServer()
    this.port = undefined
    const settings = await readSettings(this.ctx.dataDir)
    if (settings.on) await writeSettings(this.ctx.dataDir, { ...settings, on: false })
  }

  /** The app is closing: stop everything but remember that it was on. */
  async shutdown(): Promise<void> {
    await this.supervisor.stop()
    await this.closeServer()
    this.port = undefined
  }

  private async closeServer(): Promise<void> {
    this.apps.stop()
    await this.server.stop()
  }

  async wait(done: (s: SupervisorStatus) => boolean, ms: number): Promise<SupervisorStatus> {
    return this.supervisor.waitFor(done, ms)
  }

  async configure(patch: unknown): Promise<Settings> {
    const old = await readSettings(this.ctx.dataDir)
    const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
    const merged: Record<string, unknown> = { ...old }
    for (const [k, v] of Object.entries(p)) {
      if (k === 'on') continue
      const prev = (old as Record<string, unknown>)[k]
      merged[k] = v && typeof v === 'object' && prev && typeof prev === 'object' ? { ...prev, ...(v as object) } : v
    }
    return writeSettings(this.ctx.dataDir, SettingsSchema.parse(merged))
  }

  /** After the person's click on "Download cloudflared". */
  async download(): Promise<{ path: string; version: string }> {
    return downloadCloudflared(this.ctx.dataDir, { fetch: this.options.fetch })
  }

  async setToken(token: string): Promise<void> {
    await saveToken(this.ctx.dataDir, token)
  }

  async removeToken(): Promise<void> {
    await clearToken(this.ctx.dataDir)
  }

  private async listen(settings: Settings): Promise<void> {
    if (this.server.status().enabled) return
    try {
      this.port = (await this.server.start('127.0.0.1', this.requested)).port
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      // A named tunnel's dashboard points at one port; the others take any.
      if (settings.provider === 'named') throw new Error(`port ${this.requested} is in use; the named tunnel is routed to it. Free it and try again.`)
      this.port = (await this.server.start('127.0.0.1', 0)).port
    } finally {
      if (this.server.status().enabled) this.apps.start()
    }
  }
}

/** The viewer's address as the tunnel reports it; undefined (the socket's) when it reports none. */
export function clientIp(req: IncomingMessage): string | undefined {
  const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[v.length - 1] ?? '' : v ?? '').trim()
  const cf = one(req.headers['cf-connecting-ip'])
  if (isIP(cf)) return cf
  const hops = one(req.headers['x-forwarded-for']).split(',').map((h) => h.trim())
  const last = hops[hops.length - 1] ?? ''
  return isIP(last) ? last : undefined
}

const runtimes = new WeakMap<object, TunnelRuntime>()
const made = new Set<TunnelRuntime>()

/** Stops every tunnel this process made (the app is closing); each remembers whether it was on. */
export async function shutdownAll(): Promise<void> {
  await Promise.allSettled([...made].map((rt) => rt.shutdown()))
  made.clear()
}

export function tunnelFor(ctx: Pick<FeatureContext, 'library' | 'dataDir' | 'webDir' | 'now'>, options?: TunnelOptions): TunnelRuntime {
  const known = runtimes.get(ctx)
  if (known) return known
  const rt = new TunnelRuntime(ctx, options)
  runtimes.set(ctx, rt)
  made.add(rt)
  return rt
}
