/** The ai feature's API calls and shapes (src/features/ai/index.ts), and the small pieces its views share. */
import { api } from './api.js'
import { h } from './dom.js'

export type ProviderId = 'anthropic' | 'agent' | 'local'
export type Tone = 'neutral' | 'friendly' | 'formal' | 'brief'
export type Target = 'claude' | 'cursor' | 'codex'
export interface Item { atMs?: number; endMs?: number; text: string; url?: string; done?: boolean; kind?: string }
export interface Output { text: string; items?: Item[]; provider: ProviderId | 'person'; model?: string; at: string; tone?: Tone; target?: Target; translations?: Record<string, string> }
export interface Frame { atMs: number; file: string; title: string }
export interface AiFile { ai: 1; outputs: Partial<Record<string, Output>>; frames: Frame[]; voice?: { file: string; engine: string; script: string; at: string } }
/** Chapter suggestions from screen changes (GET /api/ai/:id/scenes): `text` is "m:ss title" lines, as the chapters editor holds them. */
export interface SceneSuggestions { suggestions: { atMs: number; endMs: number; title: string; source: string; titleFrom: string }[]; text: string; note?: string }
export type EmbeddingProviderId = 'builtin' | 'ollama' | 'openai'
export interface EmbeddingSettings { provider: EmbeddingProviderId; model?: string; url?: string }
/** One language model provider (CONTRACTS.md C2): a preset or the person's own; keys are never sent back. */
export interface ProviderEntry { id: string; kind: 'preset' | 'custom'; name: string; base_url: string; model: string; key_ref: string }
export interface Providers { active: string; list: ProviderEntry[] }
export interface AiSettings {
  provider: ProviderId; model: string; auto: string[]; embeddings: EmbeddingSettings; hasKey: boolean
  providers: Providers; assistant: { enabled: boolean }; keys: Record<string, boolean>; keyEnds?: Record<string, string>; keyStore: string
}
/** A moment an answer rests on: `label` is "Title, m:ss"; `link` is the formrec:// deep link to the same moment. */
export interface Citation { n: number; recordingId: string; title: string; atMs: number; endMs: number; text: string; kind: string; speaker?: string; time: string; label: string; link: string }
export interface Answer { answer: string; markdown: string; citations: Citation[]; provider: ProviderId; model?: string; mode: 'hybrid' | 'keyword'; warning?: string }
export interface Moment { recordingId: string; title: string; atMs: number; endMs: number; kind: string; speaker?: string; text: string; score: number; time: string; link: string; via: string[] }
export interface MomentSearch { hits: Moment[]; mode: 'hybrid' | 'keyword'; model: string; indexed: number; pending: number; warning?: string }
export interface IndexStatus { model: string; recordings: number; chunks: number; embedded: number; pending: number; errors: { id: string; error: string }[]; warning?: string }
/** The filters of search inside recordings: tag, person and dates as YYYY-MM-DD. */
export interface MomentFilters { space?: string; tag?: string; person?: string; from?: string; to?: string }

function query(q: string, filters: MomentFilters): string {
  const p = new URLSearchParams({ q })
  for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v)
  return p.toString()
}

const rec = (id: string): string => `/api/ai/recordings/${encodeURIComponent(id)}`

export const ai = {
  settings: () => api.json<AiSettings>('/api/ai/settings', 'GET'),
  setSettings: (patch: Partial<Omit<AiSettings, 'hasKey' | 'keys' | 'keyEnds' | 'keyStore'>> & { key?: string | null; providerKey?: { id: string; key: string | null } }) => api.json<AiSettings>('/api/ai/settings', 'PUT', patch),
  models: (id?: string) => api.json<{ models: { id: string; messages: boolean }[] }>(`/api/ai/models${id ? `?id=${encodeURIComponent(id)}` : ''}`, 'GET'),
  read: (id: string) => api.json<AiFile>(rec(id), 'GET'),
  generate: (id: string, kinds: string[], opts: { tone?: Tone; target?: Target; provider?: ProviderId } = {}) => api.json<AiFile>(`${rec(id)}/generate`, 'POST', { kinds, ...opts }),
  set: (id: string, kind: string, text: string) => api.json<AiFile>(`${rec(id)}/outputs/${kind}`, 'PUT', { text }),
  task: (id: string, n: number, done: boolean) => api.json<AiFile>(`${rec(id)}/tasks/${n}`, 'POST', { done }),
  frames: (id: string) => api.json<AiFile>(`${rec(id)}/frames`, 'POST', {}),
  scenes: (id: string) => api.json<SceneSuggestions>(`/api/ai/${encodeURIComponent(id)}/scenes`, 'GET'),
  voice: (id: string, script: string) => api.json<AiFile>(`${rec(id)}/voice`, 'POST', script ? { script } : {}),
  apply: (id: string, kind: 'title' | 'summary') => api.json<unknown>(`${rec(id)}/apply`, 'POST', { kind }),
  ask: (question: string, filters: MomentFilters & { id?: string } = {}) => api.json<Answer>('/api/ai/ask', 'POST', { question, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) }),
  semantic: (q: string, filters: MomentFilters = {}, limit = 20) => api.json<MomentSearch>(`/api/ai/semantic?${query(q, filters)}&limit=${limit}`, 'GET'),
  indexStatus: () => api.json<IndexStatus>('/api/ai/index', 'GET'),
  reindex: (rebuild = false) => api.json<IndexStatus>('/api/ai/index', 'POST', { rebuild }),
}

export const PROVIDER_LABEL: Record<Output['provider'], string> = {
  anthropic: 'a language model', agent: 'your agent', local: 'local templates', person: 'you',
}

export const LABELS: Record<string, string> = {
  title: 'Title', summary: 'Summary', chapters: 'Chapters', tasks: 'Tasks', ctas: 'Links to offer', notes: 'Meeting notes and recap',
  'jira-updates': 'Jira work updates', 'speaker-notes': 'Speaker notes', cuts: 'Suggested cuts', overlays: 'Overlays',
  'agent-prompt': 'Prompt for agent', 'doc-sop': 'SOP', 'doc-guide': 'Step-by-step guide', 'doc-pr': 'PR description',
  'doc-qa': 'QA steps', 'doc-code': 'Code docs', 'doc-confluence': 'Confluence page', 'issue-jira': 'Jira bug report',
  'issue-linear': 'Linear issue', 'issue-github': 'GitHub issue', 'msg-slack': 'Slack', 'msg-teams': 'Teams', 'msg-email': 'Email',
  'msg-jira': 'Jira comment',
}

/** Where a seek asked for by #/ask waits for the player (the player route takes no query). */
export const SEEK_KEY = 'formrec.ai.seek'

export function askSeek(id: string, ms: number): void {
  try { sessionStorage.setItem(SEEK_KEY, JSON.stringify({ id, ms })) } catch { /* storage may be off */ }
}

export function takeSeek(id: string): number | undefined {
  try {
    const raw = sessionStorage.getItem(SEEK_KEY)
    if (!raw) return undefined
    const want = JSON.parse(raw) as { id?: string; ms?: number }
    if (want.id !== id || typeof want.ms !== 'number') return undefined
    sessionStorage.removeItem(SEEK_KEY)
    return want.ms
  } catch {
    return undefined
  }
}

const SVG = 'http://www.w3.org/2000/svg'

/** The ai feature's mark (a spark) and a copy icon, inline currentColor SVG. */
export function aiIcon(name: 'spark' | 'copy' | 'agent' | 'ask' | 'scenes', size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const paths: Record<typeof name, string[]> = {
    spark: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z', 'M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z'],
    copy: ['M9 9h10v11H9z', 'M5 15V4h10'],
    agent: ['M5 8h14v11H5z', 'M12 4v4M9 13h.01M15 13h.01M9 16h6'],
    ask: ['M4 5h16v11H9l-5 4z', 'M9 10h6'],
    scenes: ['M3 5h8v14H3z', 'M13 5h8v14h-8z', 'M7 9h.01M17 9h.01'],
  }
  for (const d of paths[name]) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Copy text; the button shows it worked through a data attribute (styled), never by changing its size. */
export function copyButton(get: () => string, attrs: Record<string, string> = {}): HTMLButtonElement {
  const b = h('button', { type: 'button', class: 'ai-iconbtn', title: 'Copy', 'aria-label': 'Copy', ...attrs }, aiIcon('copy')) as HTMLButtonElement
  b.addEventListener('click', () => {
    void navigator.clipboard?.writeText(get()).then(() => {
      b.dataset['copied'] = 'true'
      setTimeout(() => { delete b.dataset['copied'] }, 1400)
    }, () => undefined)
  })
  return b
}

/** Markdown to safe HTML for the Confluence page download: every piece of text is escaped; links only when http(s). */
export function markdownToHtml(md: string, title: string): string {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const inline = (s: string): string => esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\((ai-frame-\d{1,3}\.jpg)\)/g, '<img alt="$1" src="$2" width="640">')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
  const out: string[] = []
  let list: 'ul' | 'ol' | null = null
  const close = (): void => { if (list) out.push(`</${list}>`); list = null }
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd()
    const head = /^(#{1,4})\s+(.*)$/.exec(line)
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    const num = /^\d+\.\s+(.*)$/.exec(line)
    if (head) { close(); out.push(`<h${head[1]!.length}>${inline(head[2]!)}</h${head[1]!.length}>`) }
    else if (bullet) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul' } out.push(`<li>${inline(bullet[1]!)}</li>`) }
    else if (num) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol' } out.push(`<li>${inline(num[1]!)}</li>`) }
    else if (line.trim() === '') close()
    else if (list) out.push(`<p>${inline(line.trim())}</p>`)
    else out.push(`<p>${inline(line)}</p>`)
  }
  close()
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>\n${out.join('\n')}\n</body></html>\n`
}

export function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = h('a', { href: url, download: name })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
