/**
 * Test setup (vitest.config.ts setupFiles): a test drives FormREC as the person at the window unless it says otherwise.
 * Nothing here changes the app; it plays the window's part, as the real window does once it has traded its address's
 * claim code for the key:
 * - every app (createApp) or `formrec serve` (startServe) a test makes gets TEST_WINDOW as its window key, unless the
 *   test gives its own (a test that builds the bare server passes helpers' testWindow());
 * - every fetch or node:http request to a loopback /api route carries it, unless the test sends x-formrec-window
 *   itself (NO_WINDOW sends none);
 * - every Chromium, Firefox or WebKit page a test opens holds it and its page key in sessionStorage, as the window
 *   does (the page then sends the window key on a change only from a real click or key, web/src/api.ts).
 * Tests of the window's authority (mcp-standard*, mcp-http-app) send NO_WINDOW or another value on purpose.
 */
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { vi } from 'vitest'
import { NO_WINDOW, TEST_WINDOW, WINDOW_HEADER_NAME } from './window-fixture.js'
import { pageKeyOf } from '../src/server/window-key.js'

// createApp and `formrec serve` (startServe) make a key nobody holds with newWindowKey when none is given: in tests,
// the test key. (Only this leaf module is mocked; mocking app.js reordered import cycles through the features.)
vi.mock('../src/server/window-key.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/server/window-key.js')>()
  return { ...real, newWindowKey: () => TEST_WINDOW }
})

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const realFetch = globalThis.fetch

// Tests that call node:http's request or get: the same rule as fetch below.
type RequestFn = typeof http.request
const withKey = (real: RequestFn): RequestFn => ((...args: unknown[]) => {
  const [first, second] = args
  const opts = (typeof first === 'object' && first !== null && !(first instanceof URL) ? first : typeof second === 'object' && second !== null && typeof second !== 'function' ? second : undefined) as http.RequestOptions | undefined
  const where = typeof first === 'string' || first instanceof URL ? new URL(first) : undefined
  const host = (where?.hostname ?? opts?.hostname ?? opts?.host ?? 'localhost').replace(/:\d+$/, '')
  const pathname = where?.pathname ?? (opts?.path ?? '/').split('?')[0]!
  if (!LOOPBACK.has(host) || !pathname.startsWith('/api/')) return (real as (...a: unknown[]) => http.ClientRequest)(...args)
  const req = (real as (...a: unknown[]) => http.ClientRequest)(...args)
  const given = req.getHeader(WINDOW_HEADER_NAME)
  if (given === undefined) req.setHeader(WINDOW_HEADER_NAME, TEST_WINDOW)
  else if (given === NO_WINDOW) req.removeHeader(WINDOW_HEADER_NAME)
  return req
}) as RequestFn
const WRAPPED = Symbol.for('formrec.test.windowRequest')
if (!(http.request as unknown as Record<symbol, boolean>)[WRAPPED]) {
  http.request = Object.assign(withKey(http.request), { [WRAPPED]: true })
  http.get = ((...args: Parameters<typeof http.get>) => {
    const req = (http.request as (...a: unknown[]) => http.ClientRequest)(...args)
    req.end()
    return req
  }) as typeof http.get
  syncBuiltinESMExports()
}

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  let url: URL
  try {
    url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  } catch {
    return realFetch(input, init)
  }
  if (!LOOPBACK.has(url.hostname) || !url.pathname.startsWith('/api/')) return realFetch(input, init)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (!headers.has(WINDOW_HEADER_NAME)) headers.set(WINDOW_HEADER_NAME, TEST_WINDOW)
  else if (headers.get(WINDOW_HEADER_NAME) === NO_WINDOW) headers.delete(WINDOW_HEADER_NAME)
  return realFetch(input, { ...init, headers })
}) as typeof fetch

type Keys = { key: string; page: string }
type Holder = { addInitScript(script: (keys: Keys) => void, arg: Keys): Promise<void> }
const hold = (h: Holder): Promise<void> => h.addInitScript((keys) => {
  try {
    sessionStorage.setItem('formrec.windowKey', keys.key)
    sessionStorage.setItem('formrec.pageKey', keys.page)
  } catch { /* a page with no storage */ }
}, { key: TEST_WINDOW, page: pageKeyOf(TEST_WINDOW) })

vi.mock('playwright', async (importOriginal) => {
  const real = await importOriginal<typeof import('playwright')>()
  const wrapContext = async <C extends Holder>(made: Promise<C>): Promise<C> => {
    const context = await made
    await hold(context)
    return context
  }
  const wrapBrowser = <B extends object>(browser: B): B => new Proxy(browser, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      if (prop === 'newContext') return (...args: unknown[]) => wrapContext((value as (...a: unknown[]) => Promise<Holder>).apply(target, args))
      if (prop === 'newPage') {
        return async (...args: unknown[]) => {
          const page = await (value as (...a: unknown[]) => Promise<Holder>).apply(target, args)
          await hold(page)
          return page
        }
      }
      return (value as (...a: unknown[]) => unknown).bind(target)
    },
  })
  const wrapType = <T extends object>(type: T): T => new Proxy(type, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      if (prop === 'launch') return async (...args: unknown[]) => wrapBrowser(await (value as (...a: unknown[]) => Promise<object>).apply(target, args))
      if (prop === 'launchPersistentContext') return (...args: unknown[]) => wrapContext((value as (...a: unknown[]) => Promise<Holder>).apply(target, args))
      return (value as (...a: unknown[]) => unknown).bind(target)
    },
  })
  const chromium = wrapType(real.chromium)
  const firefox = wrapType(real.firefox)
  const webkit = wrapType(real.webkit)
  return { ...real, chromium, firefox, webkit, default: { ...real, chromium, firefox, webkit } }
})
