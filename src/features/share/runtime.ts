/** The share feature's live parts for one app: who may watch (Access) and the network listener. */
import type { FeatureContext } from '../types.js'
import { engageStore } from '../engage/index.js'
import { Access } from './access.js'
import { ShareListener, type ListenerStatus } from './listener.js'
import type { Settings } from './model.js'
import { publishListener, readListener, readSettings, ShareError } from './store.js'

export interface Runtime {
  access: Access
  listener: ShareListener
  /** Start, restart (port changed) or stop the listener to match the settings. */
  apply(settings: Settings): Promise<void>
  /** The running listener: this process's, or the app's as published (for the MCP process). */
  listenerInfo(): Promise<{ port?: number; addresses: string[] } | undefined>
  stop(): Promise<void>
}

const runtimes = new WeakMap<object, Runtime>()

export function runtimeFor(ctx: Pick<FeatureContext, 'library' | 'dataDir' | 'webDir' | 'now'>): Runtime {
  const known = runtimes.get(ctx)
  if (known) return known
  const access = new Access(() => ctx.now().getTime())
  // The engage store the app runs (one per ctx), so comments and requests from share pages notify the same owner.
  const engage = engageStore(ctx as FeatureContext)
  const listener = new ShareListener({ library: ctx.library, dataDir: ctx.dataDir, webDir: ctx.webDir, access, now: ctx.now, engage })
  let port: number | undefined
  const rt: Runtime = {
    access,
    listener,
    async apply(settings) {
      const on = listener.status().enabled
      if (on && (!settings.listener.enabled || settings.listener.port !== port)) {
        await listener.stop()
        await publishListener(ctx.dataDir, undefined)
      }
      if (settings.listener.enabled && !listener.status().enabled) {
        try {
          const s: ListenerStatus = await listener.start(settings.listener.port)
          port = settings.listener.port
          await publishListener(ctx.dataDir, { port: s.port!, addresses: s.addresses, fingerprint: s.fingerprint, pid: process.pid })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          throw new ShareError(409, code === 'EADDRINUSE' ? `port ${settings.listener.port} is in use; choose another in Settings, Sharing` : `the share listener could not start: ${(error as Error).message}`)
        }
      }
    },
    async listenerInfo() {
      const s = listener.status()
      if (s.enabled) return s
      return readListener(ctx.dataDir)
    },
    async stop() {
      if (listener.status().enabled) await publishListener(ctx.dataDir, undefined)
      await listener.stop()
    },
  }
  runtimes.set(ctx, rt)
  return rt
}

export async function startFromSettings(rt: Runtime, dataDir: string): Promise<void> {
  await rt.apply(await readSettings(dataDir))
}
