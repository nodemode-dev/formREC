export interface Anchor {
  path: string; line?: number; endLine?: number; symbol?: string; note?: string
  status: string; snippet?: string; commit?: string; url?: string
}
export interface Chapter {
  stepId: string; title: string; say: string; startMs: number; endMs: number
  ui?: { route?: string; selector?: string; label?: string }; pageUrl?: string; code: Anchor[]; error?: string
}
export interface Recording {
  id: string; title: string; summary: string; source: 'person' | 'agent'; createdAt: string
  durationMs: number; codebase?: { root?: string; commit?: string; repoUrl?: string }; chapters: Chapter[]
}
export interface MarkInput { title: string; say: string; atMs: number; ui?: { route?: string }; code: string[] }

const TOKEN_KEY = 'formrec.token'

/** The run's token: from ?token= on first load, then kept for the tab only. */
export function token(): string {
  const fromUrl = new URLSearchParams(location.search).get('token')
  if (fromUrl) {
    sessionStorage.setItem(TOKEN_KEY, fromUrl)
    history.replaceState(null, '', `/${location.hash}`)
    return fromUrl
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? ''
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token()}` } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : JSON.stringify(body.error ?? res.statusText))
  return body
}

export const api = {
  list: () => call<Recording[]>('/api/recordings'),
  get: (id: string) => call<Recording>(`/api/recordings/${encodeURIComponent(id)}`),
  remove: (id: string) => call<unknown>(`/api/recordings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  media: (id: string, file: string) => `/api/recordings/${encodeURIComponent(id)}/${file}?token=${encodeURIComponent(token())}`,
  upload: (title: string, video: Blob) =>
    call<{ id: string }>(`/api/uploads?title=${encodeURIComponent(title)}`, { method: 'POST', body: video }),
  finish: (id: string, body: { title: string; summary: string; durationMs: number; marks: MarkInput[] }) =>
    call<Recording>(`/api/uploads/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
}
