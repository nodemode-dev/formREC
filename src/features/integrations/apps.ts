/**
 * Settings, Integrations, Apps: the twelve integration apps (src/apps) in one place. For each app, in APPS order: its
 * description, install folder and INSTALL.md, its fields (secrets write-only: shown as set or not set, never read back),
 * the public address it will use (the relay when one is connected, else the tunnel while it runs) and a status
 * (configured, reachable). Saving keeps the fields locally (<data>/apps/<id>.json, 0600, which the tunnel's apps read)
 * and, when a relay is connected, pushes them there with the signed PUT /relay-api/apps/:id.
 */
import { z } from 'zod'
import { readAppConfig, saveAppConfig } from '../../apps/context.js'
import { APPS } from '../../apps/index.js'
import type { AppId, IntegrationApp } from '../../apps/types.js'
import { clientFor } from '../relay/publish.js'
import { readConnection } from '../relay/state.js'
import { liveState } from '../tunnel/store.js'

/** Where the repository's docs live, for the INSTALL.md link. */
export const DOCS_BASE = 'https://github.com/nodemode-dev/formrec/blob/main'

export interface AppsEnv {
  dataDir: string
  now(): Date
  fetch?: typeof fetch
}

export interface AppFieldView {
  key: string
  label: string
  secret: boolean
  multiline: boolean
  required: boolean
  help?: string
  /** Secret fields: whether a value is saved. Other fields: the same, with the value below. */
  set: boolean
  value?: string
}

export interface AppView {
  id: AppId
  title: string
  description: string
  folder: string
  /** The install guide's path in the repository (INSTALL.md; README.md for form.md and Figma) and its link. */
  doc: { path: string; url: string }
  fields: AppFieldView[]
  /** Every required field is set. */
  configured: boolean
  /** Only when checked: did the public address answer for this app. */
  reachable?: { ok: boolean; detail: string }
}

export interface AppsBase {
  kind: 'relay' | 'tunnel' | 'none'
  url?: string
  /** Why there is none, or what the relay's key may do. */
  note: string
}

export interface AppsState {
  base: AppsBase
  apps: AppView[]
}

export async function appsBase(env: Pick<AppsEnv, 'dataDir'>): Promise<AppsBase> {
  const conn = await readConnection(env.dataDir)
  if (conn) return { kind: 'relay', url: conn.url, note: conn.owner ? `The relay ${conn.url} answers the apps.` : `The relay ${conn.url} answers the apps, but this connection is not the owner's, so settings cannot be pushed to it.` }
  const tunnel = await liveState(env.dataDir)
  if (tunnel) return { kind: 'tunnel', url: tunnel.url, note: `The public link ${tunnel.url} answers the apps while FormREC and the tunnel run.` }
  return { kind: 'none', note: 'Connect a relay or turn on the public link (Settings, Sharing) so the other products have an address to call.' }
}

/** The install guide's file name in the app's folder: INSTALL.md, except for the two whose guide is their README (form.md and Figma). */
const DOC_FILE: Partial<Record<AppId, string>> = { figma: 'README.md', formmd: 'README.md' }

function view(app: IntegrationApp, saved: Record<string, string>): AppView {
  const doc = `${app.folder}/${DOC_FILE[app.id] ?? 'INSTALL.md'}`
  const fields = app.fields.map((f): AppFieldView => {
    const have = (saved[f.key] ?? '').length > 0
    return { key: f.key, label: f.label, secret: f.secret === true, multiline: f.multiline === true, required: f.required === true, ...(f.help ? { help: f.help } : {}), set: have, ...(have && !f.secret ? { value: saved[f.key] } : {}) }
  })
  return {
    id: app.id, title: app.title, description: app.description, folder: app.folder,
    doc: { path: doc, url: `${DOCS_BASE}/${doc}` },
    fields, configured: fields.every((f) => !f.required || f.set),
  }
}

/** One probe per app: any answer under 500 from the app's mount means the address reaches this server's apps. */
async function probe(env: AppsEnv, base: AppsBase, id: AppId): Promise<{ ok: boolean; detail: string }> {
  if (!base.url) return { ok: false, detail: 'no public address' }
  try {
    const res = await (env.fetch ?? fetch)(`${base.url.replace(/\/+$/, '')}/apps/${id}/`, { signal: AbortSignal.timeout(4000), redirect: 'manual' })
    await res.arrayBuffer().catch(() => undefined)
    return res.status < 500 ? { ok: true, detail: 'reachable' } : { ok: false, detail: `the address answered ${res.status}` }
  } catch (error) {
    return { ok: false, detail: `not reachable: ${(error as Error).message}` }
  }
}

export async function appsState(env: AppsEnv, check = false): Promise<AppsState> {
  const base = await appsBase(env)
  const apps = await Promise.all(APPS.map(async (app) => {
    const v = view(app, await readAppConfig(env.dataDir, app.id))
    return check ? { ...v, reachable: await probe(env, base, app.id) } : v
  }))
  return { base, apps }
}

export const AppValues = z.object({ values: z.record(z.string().max(60), z.string().max(8000)) })

export interface SaveOutcome {
  app: AppView
  /** The relay took the settings; absent when no relay is connected. */
  pushed?: { ok: boolean; error?: string }
}

/** Keep the fields locally (an empty secret keeps what is saved) and push them to the relay when one is connected. */
export async function saveApp(env: AppsEnv, id: AppId, values: Record<string, string>): Promise<SaveOutcome> {
  const app = APPS.find((a) => a.id === id)
  if (!app) throw new Error(`no app ${id}`)
  const known = new Set(app.fields.map((f) => f.key))
  const unknown = Object.keys(values).filter((k) => !known.has(k))
  if (unknown.length) throw new Error(`${app.title} has no field ${unknown.join(', ')}`)
  const old = await readAppConfig(env.dataDir, id)
  const next: Record<string, string> = {}
  for (const f of app.fields) {
    const given = values[f.key]
    const text = given === undefined || (f.secret && given === '') ? old[f.key] ?? '' : given.trim()
    if (text) next[f.key] = text
  }
  await saveAppConfig(env.dataDir, id, next)
  const out: SaveOutcome = { app: view(app, next) }
  if (await readConnection(env.dataDir)) out.pushed = await pushApp(env, id, next)
  return out
}

export async function pushApp(env: AppsEnv, id: AppId, config: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
  try {
    const { client } = await clientFor(env)
    await client.json('PUT', `/relay-api/apps/${id}`, { config })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}
