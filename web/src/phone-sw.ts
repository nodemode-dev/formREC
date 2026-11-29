/**
 * The phone page's service worker (served at /phone/sw.js, scope /phone/). Two jobs. One: keep the page's shell
 * (the page, its scripts, styles and icons) in a cache and answer from it first, refreshing it in the background, so
 * the installed web app opens at once, with or without a connection to the computer. Two: when the browser says the
 * connection is back (Background Sync, Chrome on Android), replay the chunks the page queued in IndexedDB
 * (phone-queue.ts) even if the page was closed. The API (/phone/api/) is never cached and never answered here.
 */
import { PhoneQueue, replayPending } from './phone-queue.js'

interface Extendable { waitUntil(work: Promise<unknown>): void }
interface FetchLike extends Extendable { request: Request; respondWith(response: Promise<Response>): void }
interface Scope {
  addEventListener(type: string, listener: (event: any) => void): void
  skipWaiting(): Promise<void>
  clients: { claim(): Promise<void>; matchAll(): Promise<{ postMessage(message: unknown): void }[]> }
}
const sw = self as unknown as Scope

export const CACHE = 'formrec-phone-shell-2'
export const SYNC_TAG = 'formrec-phone-replay'
export const SHELL = [
  '/phone/', '/phone/phone.js', '/phone/phone-upload.js', '/phone/phone-queue.js', '/phone/phone-install.js', '/phone/phone-send.js', '/phone/dom.js',
  '/phone/manifest.webmanifest', '/phone/icon-192.png', '/phone/icon-512.png', '/phone/apple-touch-icon.png',
  '/app.css', '/views.css', '/styles/phone.css',
]

async function precache(): Promise<void> {
  const cache = await caches.open(CACHE)
  await Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload', credentials: 'same-origin' })).catch(() => undefined)))
}

async function forgetOldCaches(): Promise<void> {
  for (const name of await caches.keys()) if (name.startsWith('formrec-phone-shell-') && name !== CACHE) await caches.delete(name)
}

/** The cached copy at once when there is one, refreshed from the network behind it; the network when there is none. */
async function shellResponse(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request, { ignoreSearch: true })
  const refresh = fetch(request).then(async (fresh) => {
    if (fresh.ok) await cache.put(new URL(request.url).pathname === '/phone/' ? '/phone/' : request, fresh.clone())
    return fresh
  })
  if (cached) {
    refresh.catch(() => undefined)
    return cached
  }
  return refresh
}

async function replay(): Promise<void> {
  const queue = await PhoneQueue.open()
  try {
    const report = await replayPending(queue)
    if (!report.complete) throw new Error('the computer did not answer; the browser will try again')
  } finally {
    queue.close()
  }
}

sw.addEventListener('install', (event: Extendable) => {
  event.waitUntil(precache().then(() => sw.skipWaiting()))
})
sw.addEventListener('activate', (event: Extendable) => {
  event.waitUntil(forgetOldCaches().then(() => sw.clients.claim()))
})
sw.addEventListener('fetch', (event: FetchLike) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== location.origin || url.pathname.startsWith('/phone/api/')) return
  if (!SHELL.includes(url.pathname)) return
  event.respondWith(shellResponse(request))
})
sw.addEventListener('sync', (event: Extendable & { tag: string }) => {
  if (event.tag === SYNC_TAG) event.waitUntil(replay())
})
sw.addEventListener('message', (event: Extendable & { data?: { type?: string } }) => {
  if (event.data?.type === 'skip-waiting') void sw.skipWaiting()
})
