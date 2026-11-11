/** The integrations feature's calls to its own routes (/api/integrations/...), with the run's token. */
import { token } from '../api.js'

export interface FieldValue { set: true; hint: string }
export interface ServiceState {
  id: string
  connected: boolean
  fields: Record<string, string | number | boolean | string[] | FieldValue | undefined>
  lastTest?: { ok: boolean; at: string; detail: string }
}
export interface WebhookState {
  id: string; label: string; url: string; events: string[]; created: string; lastTest?: { ok: boolean; at: string; detail: string }
}
export interface SdkState {
  enabled: boolean; port: number; running?: number; error?: string
  waiting: { id: string; origin: string; name: string; code: string }[]
  paired: { origin: string; name: string; created: string }[]
}
export interface State {
  services: ServiceState[]
  webhooks: WebhookState[]
  previews: boolean
  publicBase?: string
  sdk: SdkState
  deliveries: { id: string; webhook: string; event: string; at: string; ok: boolean; attempts: number; detail: string }[]
}
export interface AppFieldState { key: string; label: string; secret: boolean; multiline: boolean; required: boolean; help?: string; set: boolean; value?: string }
export interface AppState {
  id: string; title: string; description: string; folder: string
  doc: { path: string; url: string }
  fields: AppFieldState[]
  configured: boolean
  reachable?: { ok: boolean; detail: string }
}
export interface AppsState {
  base: { kind: 'relay' | 'tunnel' | 'none'; url?: string; note: string }
  apps: AppState[]
}
export interface AppSaved { app: AppState; pushed?: { ok: boolean; error?: string } }
export interface Targets {
  link: string; local: boolean; poster?: string; mailto: string; gmail: string
  social: { linkedin: string; x: string; facebook: string }
  /** The share buttons' links (LinkedIn, X, Facebook, Gmail, the mail app): the one list, built by the server. */
  links: { id: string; label: string; href: string }[]
  newIssue: { github?: string; gitlab?: string; jira?: string; linear?: string }
  richLink: { html: string; markdown: string; text: string }
  connected: Record<string, boolean>
}
export interface Meeting {
  id: string; title: string; start: string; end: string; allDay: boolean; location?: string; joinUrl?: string; organizer?: string; record: string
}
export interface Meetings { connected: boolean; meetings: Meeting[]; remindMinutes: number; error?: string }

export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token()}` }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`/api/integrations${path}`, { ...init, headers })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : Array.isArray(body.error) ? body.error.join('; ') : res.statusText)
  return body
}

export const integrations = {
  state: () => call<State>(''),
  save: (id: string, fields: Record<string, unknown>) => call<unknown>(`/services/${id}`, { method: 'PUT', body: JSON.stringify(fields) }),
  remove: (id: string) => call<unknown>(`/services/${id}`, { method: 'DELETE' }),
  test: (id: string) => call<{ ok: boolean; detail: string }>(`/services/${id}/test`, { method: 'POST' }),
  apps: (check: boolean) => call<AppsState>(`/apps${check ? '?check=1' : ''}`),
  saveApp: (id: string, values: Record<string, string>) => call<AppSaved>(`/apps/${id}`, { method: 'PUT', body: JSON.stringify({ values }) }),
  options: (o: { previews?: boolean; publicBase?: string }) => call<unknown>('/options', { method: 'PUT', body: JSON.stringify(o) }),
  addWebhook: (w: { label: string; url: string; events: string[] }) => call<{ id: string; secret: string }>('/webhooks', { method: 'POST', body: JSON.stringify(w) }),
  removeWebhook: (id: string) => call<unknown>(`/webhooks/${id}`, { method: 'DELETE' }),
  testWebhook: (id: string) => call<{ ok: boolean; detail: string }>(`/webhooks/${id}/test`, { method: 'POST' }),
  targets: (rec: string, link?: string) => call<Targets>(`/targets/${encodeURIComponent(rec)}${link ? `?link=${encodeURIComponent(link)}` : ''}`),
  send: (rec: string, to: string, transcript?: boolean) => call<{ url?: string; posted?: boolean; local?: boolean; updated?: boolean; video?: 'uploaded' | 'unchanged' | 'card'; videoNote?: string }>(`/send/${encodeURIComponent(rec)}`, { method: 'POST', body: JSON.stringify({ to, ...(transcript === undefined ? {} : { transcript }) }) }),
  agentWorkItem: (rec: string, body: { target: string; assignee?: { kind: 'agent' | 'person'; accountId?: string; query?: string } }) => call<{ id: string; url: string; assignee?: { accountId: string; displayName?: string }; truncated: boolean }>(`/agent-work-item/${encodeURIComponent(rec)}`, { method: 'POST', body: JSON.stringify(body) }),
  formmdWorkspaces: (address: string, token: string) => call<{ user: string; workspaces: { id: string; name: string; role: string }[] }>('/formmd/workspaces', { method: 'POST', body: JSON.stringify({ address, token }) }),
  page: async (rec: string, format: 'md' | 'html'): Promise<Blob> => {
    const res = await fetch(`/api/integrations/page/${encodeURIComponent(rec)}?format=${format}`, { headers: { Authorization: `Bearer ${token()}` } })
    if (!res.ok) throw new Error(`the page could not be made (${res.status})`)
    return res.blob()
  },
  meetings: () => call<Meetings>('/meetings'),
  sdk: (o: { enabled: boolean; port?: number }) => call<SdkState>('/sdk', { method: 'PUT', body: JSON.stringify(o) }),
  decide: (id: string, approve: boolean) => call<SdkState>(`/sdk/pairings/${id}`, { method: 'POST', body: JSON.stringify({ approve }) }),
  unpair: (origin: string) => call<SdkState>(`/sdk/paired?origin=${encodeURIComponent(origin)}`, { method: 'DELETE' }),
}

/** Set text only when it changed (no repaint of an unchanged node). */
export function setText(el: Element | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}
