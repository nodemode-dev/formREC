/** The annotate routes, with the run's token (src/features/annotate/index.ts lists them). */
import { authHeaders } from './api.js'
import type { Item, Track } from './annotate-math.js'

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...authHeaders(), ...(init.body ? { 'Content-Type': 'application/json' } : {}) } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : res.statusText)
  return body
}

const base = (id: string): string => `/api/annotate/${encodeURIComponent(id)}`

export const annotateApi = {
  get: (id: string) => call<Track>(base(id)),
  put: (id: string, items: Item[]) => call<Track>(base(id), { method: 'PUT', body: JSON.stringify({ formrec: 1, kind: 'annotate', items }) }),
  add: (id: string, items: Item[]) => call<{ track: Track; added: string[] }>(`${base(id)}/items`, { method: 'POST', body: JSON.stringify({ items }) }),
}
