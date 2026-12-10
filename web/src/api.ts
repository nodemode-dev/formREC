import type { Capture } from './capture-meta.js'

export interface Anchor {
  path: string; line?: number; endLine?: number; symbol?: string; note?: string
  status: string; snippet?: string; commit?: string; url?: string
}
export interface Chapter {
  stepId: string; title: string; say: string; startMs: number; endMs: number
  ui?: { route?: string; selector?: string; label?: string }; pageUrl?: string; code: Anchor[]; error?: string
}
export type Kind = 'screen' | 'camera' | 'mic'
export interface Track {
  id: string; kind: Kind; person: string; host: boolean; file: string; offsetMs: number; durationMs: number; bytes: number; complete: boolean
}
export interface Recording {
  id: string; title: string; summary: string; source: 'person' | 'agent'; createdAt: string
  /** Set when a re-record made a new version (src/wtdiff): the date, and which version this is. */
  updatedAt?: string; version?: number
  mode?: 'walkthrough' | 'screen' | 'camera' | 'audio'; video?: string; tracks?: Track[]
  durationMs: number; codebase?: { root?: string; commit?: string; repoUrl?: string }; chapters: Chapter[]
  /** A walkthrough's page size, which is its picture's shape. */
  viewport?: { width: number; height: number }
  /** Keys pressed on screen (a walkthrough's), for the Keys panel: shortcuts, named keys and typed counts. */
  keys?: { atMs: number; label: string }[]
  /** Set on a short clip: the recording it was cut from, the span of that recording's timeline and the shape. */
  clipOf?: { id: string; startMs: number; endMs: number; shape: '9:16' | '1:1' | '16:9' }
  /** Set on a variant (src/variants): its source recording (absent when it came from a file) and its variables' values, without the private ones. */
  variantOf?: { id?: string; values: Record<string, string> }
  /** A studio take's capture: preset, what the browser applied to each track, the master WAV, clips (src/model/capture.ts). */
  capture?: Capture & { master?: Capture['master'] & { bytes: number; complete: boolean } }
}
export interface SessionTrack { id: string; kind: Kind; person: string; host: boolean; chunks: number; bytes: number; ended: boolean }
export interface Session {
  id: string; title: string; mode: 'screen' | 'camera' | 'audio'; state: 'ready' | 'recording' | 'paused' | 'stopped' | 'saved'
  take?: { startedAt: number; stoppedAt?: number; pausedAt?: number; pausedMs: number }; tracks: SessionTrack[]
}
export interface Presence { id: string; name: string; status: string; online: boolean }
export interface GuestsState {
  enabled: boolean; port?: number; links: string[]; fingerprint?: string
  devices: { id: string; name: string; created: string }[]; here: Presence[]
}
export interface MarkInput { title: string; say: string; atMs: number; ui?: { route?: string }; code: string[] }

const TOKEN_KEY = 'formrec.token'

const WINDOW_KEY = 'formrec.windowKey'
const PAGE_KEY = 'formrec.pageKey'

/**
 * The run's token: from ?token= on first load, then kept for the tab only. A page opened with the token alone keeps
 * the keys it had, so a workspace switch, which moves to a new token, keeps them too.
 */
export function token(): string {
  const params = new URLSearchParams(location.search)
  const fromUrl = params.get('token')
  if (fromUrl) {
    sessionStorage.setItem(TOKEN_KEY, fromUrl)
    history.replaceState(null, '', `/${location.hash}`)
    return fromUrl
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? ''
}

/**
 * The window's keys, from the one-use code in the fragment of the address `formrec serve` or the desktop app opened
 * (#claim=, src/server/window-key.ts): traded once with POST /api/window/claim and kept for the tab only. The code
 * leaves the address first. Undefined when the address has no code.
 */
export function claimWindow(): Promise<void> | undefined {
  const code = /(?:^#|&)claim=([A-Za-z0-9_-]{16,64})/.exec(location.hash)?.[1]
  if (!code) return undefined
  history.replaceState(null, '', `${location.pathname}#/`)
  return fetch('/api/window/claim', { method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
    .then(async (res) => {
      const got = res.ok ? ((await res.json()) as { key?: unknown; pageKey?: unknown }) : {}
      if (typeof got.key === 'string') sessionStorage.setItem(WINDOW_KEY, got.key)
      if (typeof got.pageKey === 'string') sessionStorage.setItem(PAGE_KEY, got.pageKey)
    }, () => undefined)
}

/** The window key, or '' for a page that was not opened by FormREC itself (it cannot answer agents). */
export function windowKey(): string {
  return sessionStorage.getItem(WINDOW_KEY) ?? ''
}

/**
 * How long after a person's own click or key a change counts as theirs: long enough for a save that waits on other
 * requests on a slow machine. An agent's command clears it when it starts and ends (asAgentCommand), so the length
 * gives an agent nothing.
 */
const GESTURE_MS = 30_000
let gestureAt = -Infinity

/**
 * A person's own gestures: only events the browser marks trusted, which a command an agent runs in the window
 * (agent-bridge.ts: `el.click()`, dispatched events) never makes.
 */
export function watchGestures(): void {
  const mark = (e: Event): void => { if (e.isTrusted) gestureAt = performance.now() }
  for (const type of ['pointerdown', 'keydown', 'click']) window.addEventListener(type, mark, { capture: true, passive: true })
}

let agentCommands = 0
const byPerson = (): boolean => agentCommands === 0 && performance.now() - gestureAt < GESTURE_MS

/**
 * Runs an agent's window command (agent-bridge.ts). This only narrows what keyHeaders gives: a gesture made before the
 * command does not count for it, and no change carries the window key while one runs. A change it causes after it
 * ends has no gesture of the person's, so it has no window key either; nothing here is needed to keep one out.
 */
export async function asAgentCommand<T>(run: () => T | Promise<T>): Promise<T> {
  agentCommands++
  gestureAt = -Infinity
  try {
    return await run()
  } finally {
    agentCommands--
    gestureAt = -Infinity
  }
}

/**
 * The keys a request to this app's /api carries. Every request carries the page key, which makes ordinary changes. The
 * window key, which the person's own decisions need (src/server/http.ts PERSON_ROUTES), goes on reads, on the window's
 * own bridge routes, and on a change only within a moment of the person's own click or key; so a change a command
 * an agent runs in the window causes never has it, whichever module or API sends it.
 */
export function keyHeaders(method: string, pathname: string): Record<string, string> {
  const page = sessionStorage.getItem(PAGE_KEY) ?? ''
  const key = windowKey()
  const reads = method === 'GET' || method === 'HEAD'
  return {
    ...(page ? { 'X-Formrec-Page': page } : {}),
    ...(key && (reads || pathname.startsWith('/api/window/') || byPerson()) ? { 'X-Formrec-Window': key } : {}),
  }
}

/** Every fetch to this app's /api gets its keys (keyHeaders), whichever module sends it. */
export function installWindowFetch(): void {
  const plain = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return plain(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.delete('X-Formrec-Window')
    headers.delete('X-Formrec-Page')
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    for (const [name, value] of Object.entries(keyHeaders(method, url.pathname))) headers.set(name, value)
    return plain(input, { ...init, headers })
  }
}

export function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${token()}` }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...authHeaders() } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : JSON.stringify(body.error ?? res.statusText))
  return body
}

export const api = {
  info: () => call<{ version: string; dataDir?: string; cli?: string }>('/api/info'),
  /** THIRD-PARTY-NOTICES.txt as text. */
  notices: async (): Promise<string> => {
    const res = await fetch('/api/notices', { headers: authHeaders() })
    if (!res.ok) throw new Error(res.statusText)
    return res.text()
  },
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
  json: <T>(path: string, method: string, body?: unknown) =>
    call<T>(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }),
  createSession: (title: string, mode: Session['mode']) => api.json<Session>('/api/sessions', 'POST', { title, mode }),
  session: (id: string) => call<{ session: Session; now: number; guests: Presence[] }>(`/api/sessions/${encodeURIComponent(id)}`),
  control: (id: string, action: 'start' | 'pause' | 'resume' | 'stop') => api.json<Session>(`/api/sessions/${encodeURIComponent(id)}/control`, 'POST', { action }),
  addTrack: (id: string, kind: Kind, mime: string, startedAt: number, nonce: string) =>
    api.json<SessionTrack>(`/api/sessions/${encodeURIComponent(id)}/tracks`, 'POST', { kind, mime, startedAt, nonce }),
  save: (id: string, body: { title: string; summary: string; durationMs: number; marks: MarkInput[]; capture?: Capture }) =>
    api.json<Recording>(`/api/sessions/${encodeURIComponent(id)}/save`, 'POST', body),
  guests: () => call<GuestsState>('/api/guests'),
  setGuests: (enabled: boolean) => api.json<GuestsState>('/api/guests', 'PUT', { enabled }),
  newCode: () => api.json<{ code: string; expiresAt: number }>('/api/guests/code', 'POST'),
  forget: (id: string) => call<unknown>(`/api/guests/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  formcut: (id: string) => api.json<{ projectId: string; clips: number }>(`/api/recordings/${encodeURIComponent(id)}/formcut`, 'POST'),
}
