/**
 * `formrec serve --desktop`, as the FormRec app's Tauri shell runs it: one JSON line with the window's loopback
 * address and token, that address loads the app in a browser (and the hash routes the native menu sends), another
 * port when the usual one is taken, and the server stops when standard input closes. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { chromium, type Browser } from 'playwright'
import { tempDir } from './helpers.js'

const CLI = path.resolve(import.meta.dirname, '..', 'dist', 'src', 'cli.js')

interface Ready {
  formrec: string
  version: string
  url: string
  port: number
  data: string
  recorderBrowser: boolean
}

async function startDesktop(port: number): Promise<{ child: ChildProcessWithoutNullStreams; ready: Ready; stdout: string[] }> {
  const data = await tempDir('formrec-desktop-')
  const child = spawn(process.execPath, [CLI, 'serve', '--desktop', '--open'], {
    env: { ...process.env, FORMREC_DATA: data, FORMREC_PORT: String(port), FORMREC_TOKEN: '' },
  })
  const stdout: string[] = []
  const lines = createInterface({ input: child.stdout })
  const ready = await new Promise<Ready>((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`exited ${code}`)))
    lines.on('line', (line) => {
      stdout.push(line)
      if (stdout.length === 1) resolve(JSON.parse(line) as Ready)
    })
  })
  return { child, ready, stdout }
}

function exited(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode)
    else child.once('exit', (code) => resolve(code))
  })
}

let browser: Browser

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error('run npm run build first')
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
})

describe('serve --desktop', () => {
  it('prints one JSON line whose loopback address loads the app and its routes, and stops when stdin closes', async () => {
    const { child, ready, stdout } = await startDesktop(0)
    expect(ready.formrec).toBe('desktop')
    expect(ready.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(typeof ready.recorderBrowser).toBe('boolean')
    const url = new URL(ready.url)
    expect(url.protocol).toBe('http:')
    expect(url.hostname).toBe('127.0.0.1')
    expect(Number(url.port)).toBe(ready.port)
    expect(url.searchParams.get('token')).toMatch(/^[A-Za-z0-9_-]{32,128}$/)

    const page = await browser.newPage({ deviceScaleFactor: 1 })
    const errors: Error[] = []
    page.on('pageerror', (e) => errors.push(e))
    const response = await page.goto(ready.url)
    expect(response?.status()).toBe(200)
    await page.locator('[data-menu="file"]').waitFor({ state: 'attached' })
    await page.waitForFunction(() => (document.getElementById('view')?.childElementCount ?? 0) > 0)
    // The native menu's items set these hashes in the window.
    for (const hash of ['#/library', '#/record?mode=audio', '#/demo/self-tour', '#/']) {
      await page.evaluate((h) => { window.location.hash = h }, hash)
      await page.waitForFunction((h) => window.location.hash === h, hash)
      await page.waitForFunction(() => (document.getElementById('view')?.childElementCount ?? 0) > 0)
    }
    // The token in the address is the run's: the API answers with it.
    const api = await fetch(new URL(`/api/recordings?token=${url.searchParams.get('token')}`, ready.url))
    expect(api.status).toBe(200)
    expect(errors).toEqual([])
    await page.close()

    child.stdin.end()
    expect(await exited(child)).toBe(0)
    // One line only: desktop mode prints no "formrec ready" text and opens no browser, even with --open.
    expect(stdout).toHaveLength(1)
  })

  it('takes any free loopback port when the usual one is in use', async () => {
    const holder = net.createServer()
    await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r))
    const taken = (holder.address() as net.AddressInfo).port
    try {
      const { child, ready } = await startDesktop(taken)
      expect(ready.port).not.toBe(taken)
      expect((await fetch(ready.url)).status).toBe(200)
      child.kill('SIGTERM')
      expect(await exited(child)).toBe(0)
    } finally {
      holder.close()
    }
  })
})
