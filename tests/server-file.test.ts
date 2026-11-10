/**
 * Where the running servers are (store/server-file.ts): published 0600 and removed on a clean stop, a file left by a
 * dead process or naming a port that does not answer with this data folder's token is ignored, the desktop app's
 * server is preferred, and links fall back to FORMREC_PORT. The last part runs the built CLI (needs `npm run build`).
 */
import { describe, expect, it } from 'vitest'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { createApp } from '../src/app.js'
import { loadToken } from '../src/server/token.js'
import { linkPort, liveServers, publishServer, serversDir, type PublishedServer } from '../src/store/server-file.js'
import { demosTool } from '../src/mcp/demos.js'
import { tempDir } from './helpers.js'

const CLI = path.resolve(import.meta.dirname, '..', 'dist', 'src', 'cli.js')
const run = promisify(execFile)

async function startApp(dataDir: string, token: string): Promise<{ port: number; close: () => Promise<void> }> {
  const app = createApp({ dataDir, token })
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()))
  const address = app.server.address()
  return { port: typeof address === 'object' && address ? address.port : 0, close: () => app.close() }
}

function entry(port: number, overrides: Partial<PublishedServer> = {}): PublishedServer {
  return { port, pid: process.pid, desktop: false, version: '0.0.0', started: new Date().toISOString(), ...overrides }
}

/** A file as another process would have published it (publishServer always names the file by the pid). */
async function plant(dataDir: string, server: PublishedServer): Promise<void> {
  await mkdir(serversDir(dataDir), { recursive: true })
  await writeFile(path.join(serversDir(dataDir), `${server.pid}.json`), JSON.stringify(server))
}

/** A pid that is not running: a child that has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => child.once('exit', resolve))
  return child.pid as number
}

describe('published servers', () => {
  it('publishes 0600 in a 0700 folder and removes the file again', async () => {
    const dataDir = await tempDir()
    const token = await loadToken(dataDir, {})
    const app = await startApp(dataDir, token)
    const unpublish = await publishServer(dataDir, entry(app.port, { desktop: true }))
    const file = path.join(serversDir(dataDir), `${process.pid}.json`)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(serversDir(dataDir))).mode & 0o777).toBe(0o700)
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ port: app.port, pid: process.pid, desktop: true })
    expect(await readdir(serversDir(dataDir))).toEqual([`${process.pid}.json`])
    expect((await liveServers(dataDir, token)).map((s) => s.port)).toEqual([app.port])
    unpublish()
    unpublish()
    expect(existsSync(file)).toBe(false)
    expect(await linkPort(dataDir, token, 8770)).toBe(8770)
    await app.close()
  })

  it('ignores a file from a dead process (and removes it), a closed port, the wrong token and another data folder', async () => {
    const dataDir = await tempDir()
    const token = await loadToken(dataDir, {})
    const other = await tempDir()
    const otherApp = await startApp(other, token)
    const wrongToken = await startApp(dataDir, 'x'.repeat(43))
    const closed = await startApp(dataDir, token)
    const closedPort = closed.port
    await closed.close()
    const dead = await deadPid()
    await plant(dataDir, entry(closedPort, { pid: dead, desktop: true }))
    // Live pids (this test's own, and its parent's) whose ports are not this data folder's server.
    await plant(dataDir, entry(closedPort, { pid: process.pid, desktop: true }))
    await plant(dataDir, entry(wrongToken.port, { pid: process.ppid, desktop: true }))
    expect(await liveServers(dataDir, token, 500)).toEqual([])
    expect(await linkPort(dataDir, token, 8770, 500)).toBe(8770)
    expect(existsSync(path.join(serversDir(dataDir), `${dead}.json`))).toBe(false)
    expect(existsSync(path.join(serversDir(dataDir), `${process.pid}.json`))).toBe(true)
    // Same token, different data folder: still not this folder's server.
    await plant(dataDir, entry(otherApp.port, { pid: process.pid }))
    expect(await liveServers(dataDir, token, 500)).toEqual([])
    await Promise.all([otherApp.close(), wrongToken.close()])
  })

  it('does not wait on a port that accepts and never answers', async () => {
    const dataDir = await tempDir()
    const token = await loadToken(dataDir, {})
    const silent = http.createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()))
    const address = silent.address()
    await plant(dataDir, entry(typeof address === 'object' && address ? address.port : 0))
    const started = Date.now()
    expect(await linkPort(dataDir, token, 8770, 300)).toBe(8770)
    expect(Date.now() - started).toBeLessThan(2000)
    silent.closeAllConnections()
    await new Promise<void>((resolve) => silent.close(() => resolve()))
  })

  it("prefers the desktop app's server, then the newest", async () => {
    const dataDir = await tempDir()
    const token = await loadToken(dataDir, {})
    const cli = await startApp(dataDir, token)
    const desk = await startApp(dataDir, token)
    await plant(dataDir, entry(cli.port, { pid: process.pid, started: '2026-11-10T12:00:00.000Z' }))
    await plant(dataDir, entry(desk.port, { pid: process.ppid, desktop: true, started: '2026-11-10T09:00:00.000Z' }))
    expect(await linkPort(dataDir, token, 8770)).toBe(desk.port)
    expect((await liveServers(dataDir, token)).map((s) => s.desktop)).toEqual([true, false])
    await desk.close()
    expect(await linkPort(dataDir, token, 8770)).toBe(cli.port)
    await cli.close()
    expect(await linkPort(dataDir, token, 9123)).toBe(9123)
  })

  it('formrec_demos asks for the player base on every call', async () => {
    let port = 8770
    const deps = { playerBase: async () => `http://127.0.0.1:${port}/?token=t`, demosDir: await tempDir() }
    expect((await demosTool(deps)).demos[0].player).toMatch(/^http:\/\/127\.0\.0\.1:8770\/\?token=t#\/demo\//)
    port = 8772
    expect((await demosTool(deps)).demos[0].player).toMatch(/^http:\/\/127\.0\.0\.1:8772\//)
  })
})

describe('formrec url with the desktop app', () => {
  it("names the app's port while it runs, FORMREC_PORT once it has stopped, and the file is gone", async () => {
    if (!existsSync(CLI)) throw new Error('run npm run build first')
    const data = await tempDir('formrec-links-')
    const env = { ...process.env, FORMREC_DATA: data, FORMREC_TOKEN: '' }
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [CLI, 'serve', '--desktop'], {
      env: { ...env, FORMREC_PORT: '0' },
    })
    const ready = await new Promise<{ port: number }>((resolve, reject) => {
      child.once('exit', (code) => reject(new Error(`exited ${code}`)))
      createInterface({ input: child.stdout }).once('line', (line) => resolve(JSON.parse(line) as { port: number }))
    })
    const url = async (): Promise<URL> => new URL((await run(process.execPath, [CLI, 'url'], { env: { ...env, FORMREC_PORT: '8770' } })).stdout.trim())
    const live = await url()
    expect(live.hostname).toBe('127.0.0.1')
    expect(Number(live.port)).toBe(ready.port)
    expect(live.searchParams.get('token')).toBe((await readFile(path.join(data, 'token'), 'utf8')).trim())
    expect(await readdir(serversDir(data))).toEqual([`${child.pid}.json`])
    const exit = new Promise((resolve) => child.once('exit', resolve))
    child.stdin.end()
    await exit
    expect(await readdir(serversDir(data))).toEqual([])
    expect((await url()).port).toBe('8770')
  })
})
