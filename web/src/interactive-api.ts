/** The interactive feature's API (src/features/interactive/routes.ts) and the shapes the editor reads. */
import { api, token } from './api.js'
import type { ViewDemo } from './interactive-view.js'

export interface Hotspot { x: number; y: number; width: number; height: number }
export interface DemoStep {
  id: string; title: string; text: string; image: string; atMs: number; action?: string
  hotspot?: Hotspot; hidden: boolean; textEdited: boolean; hotspotEdited: boolean; from?: 'chapter' | 'click'
}
export interface Translation {
  title: string
  steps: Record<string, { title: string; text: string; src: string }>
  end?: { title: string; text: string; cta?: string; src: string }
  at: string
}
export interface Demo {
  interactive: 1; recordingId: string; title: string; builtAt: string
  picture: { width: number; height: number; format: 'webp' | 'png' }
  steps: DemoStep[]
  end?: { title: string; text: string; cta?: { label: string; url: string }; edited: boolean }
  language?: string
  translations?: Record<string, Translation>
}
export interface LanguageState { code: string; translated: boolean; stale: boolean }
export interface DemoState {
  recordingId: string; demo: Demo | null; canBuild: boolean; reason?: string; links: string[]; embed: string[]
  translation: { language?: string; translatorReady: boolean; languages: LanguageState[] }
}
export interface StepInsight { id: string; title: string; reached: number; stoppedHere: number; leftBy: { hotspot: number; next: number; key: number } }
export interface DemoInsights {
  recordingId: string; views: number; completions: number; completionRate: number; ctaClicks: number; ctaClickRate: number
  hotspotMoves: number; nextMoves: number; keyMoves: number; hotspotShare: number; steps: StepInsight[]
}

export interface StepEdit { id: string; title?: string; text?: string; hidden?: boolean; hotspot?: Hotspot | null }

const base = (id: string): string => `/api/interactive/${encodeURIComponent(id)}`

export const interactiveApi = {
  get: (id: string) => api.json<DemoState>(base(id), 'GET'),
  build: (id: string) => api.json<DemoState>(`${base(id)}/build`, 'POST'),
  edit: (id: string, body: { title?: string; steps?: StepEdit[]; end?: { title?: string; text?: string } }) => api.json<DemoState>(base(id), 'PUT', body),
  insights: (id: string) => api.json<DemoInsights>(`${base(id)}/insights`, 'GET'),
  translate: (id: string, lang: string) => api.json<DemoState>(`${base(id)}/translate/${encodeURIComponent(lang)}`, 'POST'),
  dropTranslation: (id: string, lang: string) => api.json<DemoState>(`${base(id)}/translate/${encodeURIComponent(lang)}`, 'DELETE'),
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
    ...previewTranslations(demo),
  }
}

/** The owner's preview offers every translation the demo has (the share page leaves out one whose original was edited since). */
function previewTranslations(demo: Demo): Pick<ViewDemo, 'langs' | 'translations'> {
  const codes = Object.keys(demo.translations ?? {}).sort()
  if (codes.length === 0) return {}
  const shown = new Set(demo.steps.filter((s) => !s.hidden).map((s) => s.id))
  const translations: NonNullable<ViewDemo['translations']> = {}
  for (const code of codes) {
    const t = demo.translations![code]!
    translations[code] = {
      title: t.title,
      steps: Object.fromEntries(Object.entries(t.steps).filter(([id]) => shown.has(id)).map(([id, w]) => [id, { title: w.title, text: w.text }])),
      ...(t.end ? { end: { title: t.end.title, text: t.end.text, ...(t.end.cta ? { cta: t.end.cta } : {}) } } : {}),
    }
  }
  return { langs: codes, translations }
}
