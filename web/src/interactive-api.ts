/** The interactive feature's API (src/features/interactive/routes.ts) and the shapes the editor reads. */
import { api, token } from './api.js'
import type { ViewDemo } from './interactive-view.js'

export interface Hotspot { x: number; y: number; width: number; height: number }
export interface DemoStep {
  id: string; title: string; text: string; image: string; atMs: number; action?: string
  hotspot?: Hotspot; hidden: boolean; textEdited: boolean; hotspotEdited: boolean
}
export interface Demo {
  interactive: 1; recordingId: string; title: string; builtAt: string
  picture: { width: number; height: number; format: 'webp' | 'png' }
  steps: DemoStep[]
  end?: { title: string; text: string; cta?: { label: string; url: string }; edited: boolean }
}
export interface DemoState { recordingId: string; demo: Demo | null; canBuild: boolean; reason?: string; links: string[]; embed: string[] }

export interface StepEdit { id: string; title?: string; text?: string; hidden?: boolean; hotspot?: Hotspot | null }

const base = (id: string): string => `/api/interactive/${encodeURIComponent(id)}`

export const interactiveApi = {
  get: (id: string) => api.json<DemoState>(base(id), 'GET'),
  build: (id: string) => api.json<DemoState>(`${base(id)}/build`, 'POST'),
  edit: (id: string, body: { title?: string; steps?: StepEdit[]; end?: { title?: string; text?: string } }) => api.json<DemoState>(base(id), 'PUT', body),
  exportZip: (id: string) => api.json<{ zip: string; bytes: number; files: string[] }>(`${base(id)}/export`, 'POST'),
  zipUrl: (id: string) => `${base(id)}/export.zip?token=${encodeURIComponent(token())}`,
}

/** The demo as the player reads it: the steps that are shown, with the owner's picture URLs. */
export function viewOf(demo: Demo): ViewDemo {
  return {
    title: demo.title,
    picture: { width: demo.picture.width, height: demo.picture.height },
    steps: demo.steps.filter((s) => !s.hidden).map((s) => ({ id: s.id, title: s.title, text: s.text, image: s.image, ...(s.hotspot ? { hotspot: s.hotspot } : {}) })),
    ...(demo.end ? { end: { title: demo.end.title, text: demo.end.text, ...(demo.end.cta ? { cta: demo.end.cta } : {}) } } : {}),
  }
}
