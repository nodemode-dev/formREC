/**
 * The browser context a walkthrough runs in: viewport and emulation (page settings, a named device), and the
 * signed-in state (a saved storage state, headers, basic auth, cookies). Everything is checked before a browser is
 * launched, so a bad name fails fast and nothing is written. Secrets arrive resolved and leave only into the browser.
 */
import { devices, type BrowserContext, type BrowserContextOptions } from 'playwright'
import type { Walkthrough } from '../model/walkthrough.js'
import { readState } from './states.js'

export interface ContextSetup {
  options: BrowserContextOptions
  viewport: { width: number; height: number }
  deviceScaleFactor: number
  followNewTabs: boolean
  /** Apply what cannot be a context option (cookies, origin-scoped headers). */
  apply(context: BrowserContext): Promise<void>
}

/** Device names Playwright knows, for messages and the format doc. */
export function deviceNames(): string[] {
  return Object.keys(devices)
}

export function findDevice(name: string): (typeof devices)[string] {
  const device = devices[name]
  if (device) return device
  const lower = name.toLowerCase()
  const close = deviceNames().filter((n) => n.toLowerCase().includes(lower.split(' ')[0] ?? lower)).slice(0, 8)
  throw new Error(`unknown device "${name}"${close.length ? `; try ${close.map((n) => `"${n}"`).join(', ')}` : ''}`)
}

export async function contextSetup(
  walk: Walkthrough,
  deps: { dataDir: string; secrets: ReadonlyMap<string, string> },
): Promise<ContextSetup> {
  const page = walk.page ?? {}
  const device = page.device ? findDevice(page.device) : undefined
  const viewport = page.device && !walkSetViewport(walk) ? device!.viewport : walk.viewport
  const deviceScaleFactor = page.deviceScaleFactor ?? device?.deviceScaleFactor ?? 1
  const secret = (name: string): string => {
    const value = deps.secrets.get(name)
    if (value === undefined) throw new Error(`secret ${name} was not resolved`)
    return value
  }
  const auth = walk.auth ?? {}
  const origin = walk.baseUrl ? new URL(walk.baseUrl).origin : undefined
  if ((auth.headers || auth.basic) && !origin) {
    throw new Error('auth.headers and auth.basic need baseUrl: they are sent only to its origin')
  }
  const options: BrowserContextOptions = {
    ...(device ?? {}),
    viewport,
    deviceScaleFactor,
    ...(page.isMobile !== undefined ? { isMobile: page.isMobile } : {}),
    ...(page.hasTouch !== undefined ? { hasTouch: page.hasTouch } : {}),
    ...(page.userAgent ? { userAgent: page.userAgent } : {}),
    ...(page.colorScheme ? { colorScheme: page.colorScheme } : {}),
    ...(page.reducedMotion ? { reducedMotion: page.reducedMotion } : {}),
    ...(page.locale ? { locale: page.locale } : {}),
    ...(page.timezoneId ? { timezoneId: page.timezoneId } : {}),
    // The overlay is styled with a constructed style sheet, which CSP does not block in Chromium, with a style
    // element as the fallback; bypassing CSP keeps that fallback working on strict pages. Opt out with false.
    bypassCSP: page.bypassCSP ?? true,
    ...(auth.state ? { storageState: await readState(deps.dataDir, auth.state) } : {}),
    ...(auth.basic && origin
      ? { httpCredentials: { username: auth.basic.username, password: secret(auth.basic.password.secret), origin, send: 'always' as const } }
      : {}),
  }
  if (device) delete (options as { defaultBrowserType?: string }).defaultBrowserType
  const headers = Object.entries(auth.headers ?? {}).map(([k, ref]) => [k.toLowerCase(), secret(ref.secret)] as const)
  const cookies = (auth.cookies ?? []).map((c) => {
    const url = new URL(c.url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('cookie urls are http or https')
    return { name: c.name, value: secret(c.value.secret), url: c.url }
  })
  return {
    options,
    viewport,
    deviceScaleFactor,
    followNewTabs: page.followNewTabs ?? true,
    async apply(context) {
      if (cookies.length > 0) await context.addCookies(cookies)
      if (headers.length > 0 && origin) {
        // Headers go to the walkthrough's own origin only, never to third parties the page loads.
        await context.route(
          (url) => url.origin === origin,
          (route) => route.continue({ headers: { ...route.request().headers(), ...Object.fromEntries(headers) } }),
        )
      }
    },
  }
}

/** Whether the walkthrough gave its own viewport (zod fills the default, so compare with it). */
function walkSetViewport(walk: Walkthrough): boolean {
  return !(walk.viewport.width === 1280 && walk.viewport.height === 800)
}
