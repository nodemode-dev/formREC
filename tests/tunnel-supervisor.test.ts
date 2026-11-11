/**
 * Supervising the tunnel's child with a fake cloudflared (tests/tunnel-fake.ts): the URL parsed from its log, the state
 * file while it runs, restart with backoff after a crash (a quick tunnel's URL changes), stop, a child that ignores
 * SIGTERM, no orphan after the app stops or was killed hard, the token kept out of the arguments, and the providers
 * that are not cloudflared.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { TunnelRuntime } from '../src/features/tunnel/runtime.js'
import { readSettings, readState, stateFile, writeSettings } from '../src/features/tunnel/store.js'
import { SettingsSchema } from '../src/features/tunnel/model.js'
import { tempDir } from './helpers.js'
import { alive, writeFakeCloudflared, writeFakeCommand } from './tunnel-fake.js'

const FAST = { baseMs: 40, maxMs: 200, stableMs: 60_000 }
let data: string
let fakeDir: string
let rt: TunnelRuntime

async function runtime(options: Partial<ConstructorParameters<typeof TunnelRuntime>[1]> = {}): Promise<TunnelRuntime> {
  const ctx = { library: new Library(data), dataDir: data, webDir: path.resolve('dist/web'), now: () => new Date() }
  rt = new TunnelRuntime(ctx, { port: 0, backoff: FAST, ...options })
  return rt
}

const run = async (n: number): Promise<{ argv: string[]; tunnelToken: string | null; pid: number }> => JSON.parse(await readFile(path.join(fakeDir, `run-${n}.json`), 'utf8'))

beforeEach(async () => {
  data = await tempDir('formrec-tunnel-sup-')
  fakeDir = await tempDir('formrec-tunnel-fake-')
  process.env['FAKE_CF_DIR'] = fakeDir
  delete process.env['FAKE_CF_CRASH']
  delete process.env['FAKE_CF_IGNORE_TERM']
  await writeFakeCloudflared(path.join(data, 'bin'))
})
afterEach(async () => {
  await rt?.stop()
  delete process.env['FAKE_CF_CRASH']
  delete process.env['FAKE_CF_IGNORE_TERM']
})

describe('quick tunnel supervision', () => {
  it('starts cloudflared on the origin\'s port, reads the URL from its log, keeps state.json while it runs', async () => {
    await runtime()
    const started = await rt.start()
    expect(['starting', 'running']).toContain(started.state)
    const s = await rt.wait((x) => x.url !== undefined, 10_000)
    expect(s.url).toBe('https://fake-1.trycloudflare.com')
    expect(s.state).toBe('running')
    const port = (await rt.status()).port!
    expect((await run(1)).argv).toEqual(['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`])
    const state = (await readState(data))!
    expect(state).toMatchObject({ url: 'https://fake-1.trycloudflare.com', provider: 'quick', pid: (await run(1)).pid })
    expect(Date.parse(state.startedAt)).toBeGreaterThan(0)
    expect(((await stat(stateFile(data))).mode & 0o777).toString(8)).toBe('600')
    expect(((await stat(path.dirname(stateFile(data)))).mode & 0o777).toString(8)).toBe('700')
    expect((await readSettings(data)).on).toBe(true)
    const status = await rt.status()
    expect(status.linkChanges).toBe(true)
    expect(status.recent.join('\n')).toContain('Your quick Tunnel has been created')
  })

  it('stop kills the child, removes state.json and leaves the tunnel off at the next start', async () => {
    await runtime()
    await rt.start()
    await rt.wait((x) => x.url !== undefined, 10_000)
    const { pid } = await run(1)
    expect(alive(pid)).toBe(true)
    await rt.stop()
    expect(alive(pid)).toBe(false)
    await expect(stat(stateFile(data))).rejects.toThrow()
    expect((await rt.status()).state).toBe('off')
    expect((await readSettings(data)).on).toBe(false)
  })

  it('stop kills a child that ignores SIGTERM', async () => {
    process.env['FAKE_CF_IGNORE_TERM'] = '1'
    await runtime()
    await rt.start()
    await rt.wait((x) => x.url !== undefined, 10_000)
    const { pid } = await run(1)
    await rt.stop()
    expect(alive(pid)).toBe(false)
  }, 15_000)

  it('restarts with backoff after an unexpected exit, and shows the new link (it changes)', async () => {
    process.env['FAKE_CF_CRASH'] = '1'
    await runtime()
    await rt.start()
    const first = await rt.wait((x) => x.url !== undefined, 10_000)
    expect(first.url).toBe('https://fake-1.trycloudflare.com')
    const down = await rt.wait((x) => x.state === 'restarting', 10_000)
    expect(down.url).toBeUndefined()
    expect(down.error).toMatch(/exited with code 1; starting again/)
    expect(down.restarts).toBe(1)
    const again = await rt.wait((x) => x.url !== undefined && x.url !== 'https://fake-1.trycloudflare.com', 10_000)
    expect(again.url).toBe('https://fake-2.trycloudflare.com')
    expect(again.state).toBe('running')
    expect((await readState(data))!.url).toBe('https://fake-2.trycloudflare.com')
  })

  it('gives up after a child that keeps dying young, and says so', async () => {
    process.env['FAKE_CF_CRASH'] = '99'
    await runtime({ backoff: { baseMs: 5, maxMs: 10, stableMs: 60_000 } })
    await rt.start()
    const s = await rt.wait((x) => x.state === 'error', 30_000)
    expect(s.error).toMatch(/keeps stopping/)
    await expect(stat(stateFile(data))).rejects.toThrow()
  }, 40_000)

  it('does not start and says how to install when cloudflared is missing', async () => {
    const empty = await tempDir('formrec-tunnel-empty-')
    const saved = process.env['PATH']
    process.env['PATH'] = ''
    try {
      data = empty
      await runtime()
      const s = await rt.start()
      expect(s.state).toBe('error')
      expect(s.error).toMatch(/cloudflared is not installed/)
      expect((await rt.status()).install.steps.length).toBeGreaterThan(0)
      expect((await readSettings(empty)).on).toBe(false)
    } finally {
      process.env['PATH'] = saved
    }
  })
})

describe('no orphans', () => {
  it('closing the app stops the child but remembers the tunnel was on; the next app start brings it back', async () => {
    const dataDir = data
    const app: App = createApp({ dataDir, token: 't'.repeat(40), webDir: path.resolve('dist/web') })
    process.env['FORMREC_TUNNEL_PORT'] = '0'
    try {
      await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${(app.server.address() as import('node:net').AddressInfo).port}`
      const res = await fetch(`${base}/api/tunnel/start`, { method: 'POST', headers: { Authorization: `Bearer ${'t'.repeat(40)}` } })
      const body = (await res.json()) as { status: { url: string; state: string } }
      expect(body.status.url).toBe('https://fake-1.trycloudflare.com')
      const pid = (await run(1)).pid
      await app.close()
      expect(alive(pid)).toBe(false)
      await expect(stat(stateFile(data))).rejects.toThrow()
      expect((await readSettings(data)).on).toBe(true)
      const again: App = createApp({ dataDir, token: 't'.repeat(40), webDir: path.resolve('dist/web') })
      try {
        await new Promise<void>((r) => again.server.listen(0, '127.0.0.1', r))
        for (let i = 0; i < 100 && !(await readState(data)); i += 1) await new Promise((r) => setTimeout(r, 100))
        const state = (await readState(data))!
        expect(state.url).toBe('https://fake-2.trycloudflare.com')
        expect(alive(state.pid)).toBe(true)
      } finally {
        await again.close()
      }
    } finally {
      delete process.env['FORMREC_TUNNEL_PORT']
    }
  }, 30_000)

  it('a tunnel child left by an app that was killed hard is stopped before the next one starts', async () => {
    const stale = spawn(path.join(data, 'bin', 'cloudflared'), ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:1'], { stdio: 'ignore', env: { ...process.env, FAKE_CF_DIR: await tempDir('formrec-tunnel-stale-') } })
    await new Promise((r) => setTimeout(r, 400))
    await mkdir(path.join(data, 'tunnel'), { recursive: true })
    await writeFile(stateFile(data), JSON.stringify({ url: 'https://old.trycloudflare.com', provider: 'quick', pid: stale.pid, startedAt: new Date().toISOString() }))
    expect(alive(stale.pid!)).toBe(true)
    await runtime()
    await rt.start()
    await rt.wait((x) => x.url !== undefined, 10_000)
    await new Promise((r) => setTimeout(r, 200))
    expect(alive(stale.pid!)).toBe(false)
    expect((await readState(data))!.url).toBe('https://fake-1.trycloudflare.com')
  }, 20_000)

  it('a state file naming a dead process is not a live tunnel', async () => {
    const { liveState } = await import('../src/features/tunnel/store.js')
    await mkdir(path.join(data, 'tunnel'), { recursive: true })
    await writeFile(stateFile(data), JSON.stringify({ url: 'https://old.trycloudflare.com', provider: 'quick', pid: 3_999_999, startedAt: new Date().toISOString() }))
    expect(await liveState(data)).toBeUndefined()
  })
})

describe('the other providers', () => {
  it('named: runs the connector with the token in its environment only, serves the person\'s host name', async () => {
    await runtime()
    await writeSettings(data, SettingsSchema.parse({ provider: 'named', named: { hostname: 'videos.example.com' } }))
    expect((await rt.start()).state).toBe('error')
    await rt.setToken('eyJhIjoiZmFrZSIsInQiOiJ0b2tlbiJ9'.padEnd(40, 'A'))
    expect(((await stat(path.join(data, 'tunnel', 'token'))).mode & 0o777).toString(8)).toBe('600')
    await runtime()
    await rt.start()
    const s = await rt.wait((x) => x.state === 'running', 10_000)
    expect(s.url).toBe('https://videos.example.com')
    const ran = await run(1)
    expect(ran.argv).toEqual(['tunnel', '--no-autoupdate', 'run'])
    expect(ran.tunnelToken).toMatch(/^eyJhIjoiZmFrZSIs/)
    const status = await rt.status()
    expect(status.hasToken).toBe(true)
    expect(JSON.stringify(status)).not.toContain('eyJhIjoiZmFrZSIs')
    expect(status.linkChanges).toBe(false)
    expect(status.recent.join('\n')).not.toContain('eyJhIjoiZmFrZSIs')
  })

  it('custom: runs the person\'s command with {port} and reads the URL by their pattern (Tailscale-style output)', async () => {
    const tools = await tempDir('formrec-tunnel-tools-')
    const script = await writeFakeCommand(tools, 'funnel-tool', ['Available on the internet:', '', 'https://box.tail9999.ts.net/', '|-- / proxy http://127.0.0.1:{port}'])
    await runtime()
    await writeSettings(data, SettingsSchema.parse({ provider: 'custom', custom: { preset: 'tailscale', command: `${script} funnel {port}`, pattern: 'https://[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.ts\\.net' } }))
    await rt.start()
    const s = await rt.wait((x) => x.url !== undefined, 10_000)
    expect(s.url).toBe('https://box.tail9999.ts.net')
    expect((await readState(data))!.provider).toBe('custom')
    const port = (await rt.status()).port
    const seen = await rt.wait((x) => x.recent.some((l) => l.includes(`proxy http://127.0.0.1:${port}`)), 10_000)
    expect(seen.recent.some((l) => l.includes(`proxy http://127.0.0.1:${port}`))).toBe(true)
  })

  it('custom: a command that is not installed is an error naming it, not a restart loop', async () => {
    await runtime()
    await writeSettings(data, SettingsSchema.parse({ provider: 'custom', custom: { preset: 'other', command: 'formrec-no-such-tunnel-tool {port}', pattern: 'https://\\S+' } }))
    await rt.start()
    const s = await rt.wait((x) => x.state === 'error', 10_000)
    expect(s.error).toMatch(/formrec-no-such-tunnel-tool was not found/)
    expect(s.restarts).toBe(0)
  })
})
