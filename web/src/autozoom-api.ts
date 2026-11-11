/** The automatic zoom routes, with the run's token (src/features/autozoom/index.ts lists them). */
import { authHeaders } from './api.js'
import type { Item } from './annotate-math.js'

export interface ZoomSuggestion {
  id: string
  startMs: number
  endMs: number
  x: number
  y: number
  scale: number
  easeMs: number
  box: { x: number; y: number; w: number; h: number }
  targets: number
  steps: string[]
  source: 'walkthrough' | 'clicks'
  label: string
  applied: boolean
}

export interface ZoomSuggestions {
  id: string
  durationMs: number
  from: 'chapters' | 'clicks.jsonl' | 'desktop' | 'annotate' | 'none'
  suggestions: ZoomSuggestion[]
  covered: number
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...authHeaders(), ...(init.body ? { 'Content-Type': 'application/json' } : {}) } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : res.statusText)
  return body
}

const base = (id: string): string => `/api/autozoom/${encodeURIComponent(id)}`

export const autozoomApi = {
  get: (id: string) => call<ZoomSuggestions>(base(id)),
  apply: (id: string, ids?: string[]) => call<ZoomSuggestions & { applied: string[] }>(base(id), { method: 'POST', body: JSON.stringify(ids ? { ids } : { all: true }) }),
  clear: (id: string) => call<{ removed: number; ids: string[] }>(base(id), { method: 'DELETE' }),
  putClicks: (id: string, clicks: ClickLine[]) => call<{ saved: number; dropped: number }>(`${base(id)}/clicks`, { method: 'PUT', body: JSON.stringify({ clicks }) }),
}

/** One click: ms on the take, the place in the captured surface's pixels, and that surface's size. */
export interface ClickLine { t: number; x: number; y: number; w: number; h: number; button: 'left' | 'right' | 'middle'; source: 'studio' | 'extension' | 'desktop' | 'other' }

/** The annotate zoom item a suggestion stands for (what the server adds when it is applied). */
export function zoomItem(s: ZoomSuggestion): Item {
  return { kind: 'zoom', id: s.id, startMs: s.startMs, endMs: s.endMs, fadeMs: 0, x: s.x, y: s.y, scale: s.scale, easeMs: s.easeMs }
}
