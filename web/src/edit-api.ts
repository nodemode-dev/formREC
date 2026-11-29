/** The edit feature's calls to /api/edit, with the run's token like ../../api.ts. */
import { token } from './api.js'
import type { Segment } from './edit-logic.js'

export interface EditState {
  segments: Segment[]
  background: { kind: 'none' | 'color' | 'gradient'; color: string; color2: string; padding: number }
  music: { file: string; name?: string; volume: number; duck: boolean } | null
  noise: 'off' | 'light' | 'strong' | 'voice'
  captions: boolean
  tts: { id: string; startMs: number; endMs: number; text: string; engine: string }[]
}
export interface Word { text: string; startMs: number; endMs: number; speaker?: string; filler?: boolean }
export interface EditInfo {
  id: string; title: string; mode?: string; durationMs: number; editedMs: number; original: boolean; saved: boolean; current: number
  state: EditState
  versions: { n: number; createdAt: string; label: string; editedMs: number }[]
  transcript: { language?: string; words: Word[] } | null
  outputs: { file: string; bytes: number }[]
  jobs?: Job[]
}
export interface Job { id: string; state: 'running' | 'done' | 'failed'; percent: number; file?: string; error?: string; notes: string[]; format: string; version: number }
export interface Suggestion { kind: 'filler' | 'repeat' | 'silence'; startMs: number; endMs: number; text: string }
export interface Status { ffmpeg: { found: boolean; path: string; version?: string; subtitles: boolean; rnnoiseModel?: string }; tts: { name: string } | null }

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/edit/${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token()}` } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : `The editor's request failed (${res.status}).`)
  return body
}

const post = <T>(path: string, body: unknown): Promise<T> =>
  call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const enc = encodeURIComponent

export const editApi = {
  status: () => call<Status>('-/status'),
  job: (id: string) => call<Job>(`-/jobs/${enc(id)}`),
  get: (id: string) => call<EditInfo>(enc(id)),
  op: (id: string, op: Record<string, unknown>) => post<EditInfo>(`${enc(id)}/ops`, op),
  revert: (id: string, version?: number) => post<EditInfo>(`${enc(id)}/revert`, version === undefined ? {} : { version }),
  suggestions: (id: string, kind: 'fillers' | 'repeats' | 'silences') => call<{ suggestions: Suggestion[] }>(`${enc(id)}/suggestions?kind=${kind}`),
  cleanup: (id: string, body: Record<string, unknown>) => post<EditInfo & { removed: Suggestion[]; notes: string[] }>(`${enc(id)}/cleanup`, body),
  tts: (id: string, body: { startMs: number; endMs: number; text: string }) => post<EditInfo>(`${enc(id)}/tts`, body),
  upload: (id: string, kind: 'clip' | 'music', file: File) =>
    call<{ file: string; durationMs: number; name: string }>(`${enc(id)}/${kind}?name=${enc(file.name)}`, { method: 'POST', body: file }),
  thumbnail: (id: string, body: { kind: 'auto' | 'frame'; atMs?: number }) => post<{ file: string }>(`${enc(id)}/thumbnail`, body),
  customThumbnail: (id: string, file: File) =>
    call<{ file: string }>(`${enc(id)}/thumbnail`, { method: 'POST', headers: { 'Content-Type': file.type || 'image/png' }, body: file }),
  gif: (id: string) => post<{ file: string }>(`${enc(id)}/gif`, {}),
  peaks: (id: string) => call<{ peaks: number[] }>(`${enc(id)}/peaks`),
  filmstrip: (id: string) => post<{ file: string; frames: number }>(`${enc(id)}/filmstrip`, {}),
  export: (id: string, body: { format: string; height: number; width?: number; layout?: 'bubble' | 'screen' | 'camera' | 'side' | 'stack'; captions?: boolean; noiseFilter?: boolean }) => post<Job>(`${enc(id)}/export`, body),
  duplicate: (id: string) => post<{ id: string; title: string }>(`${enc(id)}/duplicate`, {}),
  send: (id: string, to: 'formencoder' | 'formwav') => post<{ file: string; text: string }>(`${enc(id)}/send`, { to }),
}

/** Polls an export until it ends, reporting progress. */
export async function follow(job: Job, onProgress: (job: Job) => void): Promise<Job> {
  let cur = job
  while (cur.state === 'running') {
    onProgress(cur)
    await new Promise((r) => setTimeout(r, 400))
    cur = await editApi.job(cur.id)
  }
  onProgress(cur)
  return cur
}
