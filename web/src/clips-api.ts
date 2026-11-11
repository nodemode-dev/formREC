/** The clips feature's calls to its routes (/api/clips/...), with the run's token, and the shapes they answer. */
import { api } from './api.js'

export type Shape = '9:16' | '1:1' | '16:9'
export const SHAPES: readonly Shape[] = ['9:16', '1:1', '16:9']

export interface ClipRow {
  id: string; title: string; sourceId: string; startMs: number; endMs: number; durationMs: number; shape: Shape; createdAt: string; player?: string
}
export interface ClipList { sourceId: string; clips: ClipRow[]; running: { done: number; total: number } | null }
export interface MadeClips { clips: ClipRow[]; picked: { method: 'heuristic' | 'anthropic'; explain: string; notes: string[] }; notes: string[] }

const base = (id: string): string => `/api/clips/${encodeURIComponent(id)}`

export const clipsApi = {
  list: (id: string) => api.json<ClipList>(base(id), 'GET'),
  make: (id: string, body: { count: number; shapes: Shape[]; captions: boolean }) => api.json<MadeClips>(base(id), 'POST', body),
  remove: (id: string, clipId: string) => api.json<{ deleted: string }>(`${base(id)}/${encodeURIComponent(clipId)}`, 'DELETE'),
}
