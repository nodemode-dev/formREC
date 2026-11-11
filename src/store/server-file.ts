/**
 * Where the running servers are. Every `formrec serve` (the command line's or the desktop app's) publishes one file,
 * `<data>/servers/<pid>.json` (port, pid, desktop, version, started), written atomically, 0600, and removed when it
 * stops cleanly, so links an agent builds open the server that is actually running, the app's window first.
 *
 * A file is only a hint: a crashed server leaves one behind and another program could hold its port by then. A
 * published server counts only when its process is alive and it answers `GET /api/info` on 127.0.0.1 with this data
 * folder's token and this data folder within a short timeout. The host is never read from the file: loopback only.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'

export interface PublishedServer {
  port: number
  pid: number
  desktop: boolean
  version: string
  started: string
}

const HOST = '127.0.0.1'
export const PROBE_TIMEOUT_MS = 800

export function serversDir(dataDir: string): string {
  return path.join(dataDir, 'servers')
}

function serverFile(dataDir: string, pid: number): string {
  return path.join(serversDir(dataDir), `${pid}.json`)
}

/** Publish this server; returns a function that removes the file again (safe to call more than once, synchronous for exit handlers). */
export async function publishServer(dataDir: string, server: PublishedServer): Promise<() => void> {
  const dir = serversDir(dataDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const file = serverFile(dataDir, server.pid)
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(server)}\n`, { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, file)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    rmSync(file, { force: true })
  }
}

function parse(text: string): PublishedServer | undefined {
  try {
    const v = JSON.parse(text) as Partial<PublishedServer>
    if (!Number.isInteger(v.port) || (v.port as number) < 1 || (v.port as number) > 65_535) return undefined
    if (!Number.isInteger(v.pid) || (v.pid as number) < 1) return undefined
    return {
      port: v.port as number,
      pid: v.pid as number,
      desktop: v.desktop === true,
      version: typeof v.version === 'string' ? v.version : '',
      started: typeof v.started === 'string' ? v.started : '',
    }
  } catch {
    return undefined
  }
}

/** Whether a process with this id exists (EPERM: it exists but is someone else's). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether 127.0.0.1:port is a FormRec server for this data folder: /api/info answers 200 with the token, naming the same folder. */
export function answersWithToken(port: number, token: string, dataDir: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(ok)
    }
    const req = http.get(
      { host: HOST, port, path: '/api/info', headers: { authorization: `Bearer ${token}`, host: `${HOST}:${port}` }, agent: false },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
          if (body.length > 64 * 1024) req.destroy()
        })
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(false)
          try {
            const info = JSON.parse(body) as { dataDir?: unknown }
            finish(typeof info.dataDir === 'string' && path.resolve(info.dataDir) === path.resolve(dataDir))
          } catch {
            finish(false)
          }
        })
        res.on('error', () => finish(false))
      },
    )
    req.on('error', () => finish(false))
    const timer = setTimeout(() => {
      req.destroy()
      finish(false)
    }, timeoutMs)
  })
}

/**
 * The live published servers for this data folder, the desktop app's first, then the newest. Files whose process is
 * gone are removed; a file whose process lives but whose port does not answer with the token is skipped and kept.
 */
export async function liveServers(dataDir: string, token: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<PublishedServer[]> {
  const dir = serversDir(dataDir)
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => /^\d+\.json$/.test(n))
  const checked = await Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name)
      const server = parse(await readFile(file, 'utf8').catch(() => ''))
      if (!server || `${server.pid}.json` !== name) return undefined
      if (!processAlive(server.pid)) {
        await rm(file, { force: true }).catch(() => undefined)
        return undefined
      }
      return (await answersWithToken(server.port, token, dataDir, timeoutMs)) ? server : undefined
    }),
  )
  return checked
    .filter((s): s is PublishedServer => s !== undefined)
    .sort((a, b) => Number(b.desktop) - Number(a.desktop) || b.started.localeCompare(a.started))
}

/** The port links should use: a live published server's (the desktop app's first), else the fallback (FORMREC_PORT). */
export async function linkPort(dataDir: string, token: string, fallback: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<number> {
  return (await liveServers(dataDir, token, timeoutMs))[0]?.port ?? fallback
}
