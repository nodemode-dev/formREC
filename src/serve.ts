/**
 * The host behind `formrec serve` (plain and `--desktop`): it opens an app for a data folder on a loopback port,
 * publishes the server file (store/server-file.ts) and lends the app `switchTo`, so a workspace switch is live: the
 * running app is closed completely (features stopped, listeners closed, timers cleared, child processes stopped),
 * the other profile's folder is opened on the same port with its own token, its server file replaces the old one,
 * and the page moves to the new address in the same window (R4-22). Switches run one at a time; switching to the
 * folder already open changes nothing. When the new folder cannot be opened the old one is opened again.
 *
 * The host makes one window key for its whole run (src/server/window-key.ts) and gives it to every app it opens, so the
 * window keeps it across a switch. `url` carries a fresh one-use claim code for it in the fragment (`#claim=`), never
 * the key itself, and is only ever printed on this process's standard output (the line `formrec serve` prints, or the
 * desktop app's JSON line on its pipe); neither is ever written to a file.
 */
import path from 'node:path'
import { createApp, type App, type AppOptions } from './app.js'
import { loadToken } from './server/token.js'
import { CLAIM_PARAM, newWindowKey, WindowClaims } from './server/window-key.js'
import { sealSecretFiles } from './store/secret-files.js'
import { publishServer } from './store/server-file.js'
import { version } from './version.js'

export interface ServeOptions {
  dataDir: string
  /** The loopback address to listen on. */
  host: string
  port: number
  /** Desktop mode: when the port is taken, any free loopback port will do (the first open only). */
  desktop?: boolean
  /** The rest of the app's options (codebase, guest listener, client folder, engine); dataDir and token are the host's. */
  app?: Omit<AppOptions, 'dataDir' | 'token' | 'host' | 'windowKey' | 'claims'>
}

export interface Serving {
  /** The address of the app open now, with its token and the window key: print it on standard output only. */
  readonly url: string
  readonly port: number
  readonly dataDir: string
  readonly app: App
  /** Resolves when no switch is running. */
  idle(): Promise<void>
  switchTo(dataDir: string): Promise<{ url: string }>
  /** Closes the app and removes its server file. */
  close: () => Promise<void>
}

interface Open {
  app: App
  dataDir: string
  token: string
  unpublish: () => void
}

const SETTLE_TRIES = 40
const SETTLE_MS = 50

function listen(app: App, host: string, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    app.server.once('error', reject)
    app.server.listen(port, host, () => {
      app.server.off('error', reject)
      resolve()
    })
  })
}

/** Listens on the port the old app just freed: a socket from the old app may take a moment to let go. */
async function listenSettled(app: App, host: string, port: number): Promise<void> {
  for (let n = 1; ; n++) {
    try {
      return await listen(app, host, port)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || n >= SETTLE_TRIES) throw error
      await new Promise((r) => setTimeout(r, SETTLE_MS))
    }
  }
}

export async function startServe(options: ServeOptions): Promise<Serving> {
  let current!: Open
  let port = options.port
  let chain: Promise<unknown> = Promise.resolve()
  const windowKey = newWindowKey()
  const claims = new WindowClaims(windowKey)
  const urlOf = (token: string): string => `http://${options.host}:${port}/?token=${token}`

  const open = async (dataDir: string, first: boolean): Promise<Open> => {
    const token = await loadToken(dataDir)
    await sealSecretFiles(dataDir)
    const app = createApp({ ...options.app, dataDir, token, windowKey, claims, host: { switchTo: (dir) => serving.switchTo(dir) } })
    try {
      if (first) {
        try {
          await listen(app, options.host, port)
        } catch (error) {
          // The app asks for its usual port so the page keeps its origin (and its saved settings) between launches;
          // when another program holds it, any free loopback port will do.
          if (options.desktop !== true || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
          await listen(app, options.host, 0)
        }
        const address = app.server.address()
        if (typeof address === 'object' && address) port = address.port
      } else {
        await listenSettled(app, options.host, port)
      }
      const unpublish = await publishServer(dataDir, { port, pid: process.pid, desktop: options.desktop === true, version: version(), started: new Date().toISOString() })
      return { app, dataDir, token, unpublish }
    } catch (error) {
      await app.close().catch(() => undefined)
      throw error
    }
  }

  const swap = async (dataDir: string): Promise<{ url: string }> => {
    const target = path.resolve(dataDir)
    if (target === path.resolve(current.dataDir)) return { url: urlOf(current.token) }
    const old = current
    old.unpublish()
    await old.app.close()
    try {
      current = await open(target, false)
    } catch (error) {
      current = await open(old.dataDir, false)
      throw error
    }
    return { url: urlOf(current.token) }
  }

  const serving: Serving = {
    get url() { return `${urlOf(current.token)}#${CLAIM_PARAM}=${claims.mint()}` },
    get port() { return port },
    get dataDir() { return current.dataDir },
    get app() { return current.app },
    idle: async () => { await chain.catch(() => undefined) },
    switchTo(dataDir) {
      const run = chain.catch(() => undefined).then(() => swap(dataDir))
      chain = run
      return run
    },
    async close() {
      await chain.catch(() => undefined)
      current.unpublish()
      await current.app.close()
    },
  }
  current = await open(path.resolve(options.dataDir), true)
  const onExit = (): void => current.unpublish()
  process.on('exit', onExit)
  const close = serving.close
  serving.close = async () => {
    await close()
    process.off('exit', onExit)
  }
  return serving
}
