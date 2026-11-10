/**
 * The transcripts routes as the client calls them (src/features/transcripts/index.ts): one fetch wrapper that sends the
 * run's token and turns an error reply into an Error with the server's words, and the shapes of the status reply.
 */
import { authHeaders } from '../api.js'

export interface Job { state: 'queued' | 'running' | 'done' | 'error'; progress: number; message: string }

export interface ModelInfo {
  name: string
  label: string
  bytes: number
  speed: string
  englishOnly: boolean
  tdrz: boolean
  url: string
  present: boolean
  partialBytes: number
  job: Job | null
}

export interface Settings {
  auto: boolean
  model: string
  language: string
  device: 'auto' | 'cpu' | 'gpu'
  threads: number
  translate: boolean
  mixedSpeakers: 'off' | 'tinydiarize'
  liveModel: string
}

export interface Status {
  engine: { name: string; available: boolean; path?: string; stream: string | null }
  capabilities: { probed: boolean; backends: string[]; gpu: boolean; recommended: string; info?: string } | null
  ffmpeg: { available: boolean }
  models: ModelInfo[]
  settings: Settings
  languages: [string, string][]
  translator: { configured: boolean }
  live: { mode: 'stream' | 'chunked' | 'none'; model?: string; message: string }
}

export async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `request failed (${res.status})`)
  return json
}

/** "148 MB", "1.5 GB": sizes as the model list shows them. */
export function megabytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
}
