/**
 * `formrec login <url> --name NAME`: a person signs in to a site in a visible Chromium window, then closes the window
 * (or presses Enter in the terminal), and the browser's cookies and local storage are saved as the signed-in state
 * NAME (<data>/runner/states/NAME.json, 0600). A walkthrough then says "auth": { "state": "NAME" } and is recorded
 * signed in, without a password in the walkthrough, the video or the captions. The person types the password; no
 * agent sees it.
 */
import { randomBytes } from 'node:crypto'
import { rename, writeFile } from 'node:fs/promises'
import { chromium, type Browser, type Page } from 'playwright'
import { resolveUrl } from './locate.js'
import { ensureStatesDir, stateFile } from './states.js'
import { launchHelp } from './browsers.js'

export const LOGIN_DEADLINE_MS = 30 * 60_000

export interface LoginOptions {
  url: string
  name: string
  dataDir: string
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  /** Resolves when the person is done; default: the window closes. Gets the page to wait on. */
  done?: (page: Page) => Promise<void>
  viewport?: { width: number; height: number }
  deadlineMs?: number
}

export async function loginFlow(opts: LoginOptions): Promise<{ name: string; file: string; cookies: number; origins: number }> {
  const url = resolveUrl(opts.url)
  const file = stateFile(opts.dataDir, opts.name)
  await ensureStatesDir(opts.dataDir)
  const browser =
    opts.browser ??
    (await chromium.launch({ headless: false }).catch((e: Error) => {
      throw launchHelp(e, true)
    }))
  try {
    const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1280, height: 860 } })
    const page = await context.newPage()
    await page.goto(url, { waitUntil: 'load' })
    const done = opts.done ? opts.done(page) : page.waitForEvent('close', { timeout: 0 }).then(() => undefined)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      done,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the sign-in window was open past its deadline')), opts.deadlineMs ?? LOGIN_DEADLINE_MS)
      }),
    ]).finally(() => clearTimeout(timer))
    const state = await context.storageState()
    await context.close()
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
    await rename(tmp, file)
    return { name: opts.name, file, cookies: state.cookies.length, origins: state.origins.length }
  } finally {
    if (!opts.browser) await browser.close()
  }
}

/** Resolves when the person presses Enter on stdin (for terminals where closing the window is awkward). */
export function enterPressed(stdin: NodeJS.ReadStream = process.stdin): Promise<void> {
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      if (chunk.includes(10) || chunk.includes(13)) {
        stdin.off('data', onData)
        stdin.pause()
        resolve()
      }
    }
    stdin.on('data', onData)
    stdin.resume()
  })
}
