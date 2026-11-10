/**
 * The analytics feature's client side: Settings, Analytics export. The destinations (a folder for CSV or NDJSON
 * files, the person's own PostgreSQL, BigQuery or Snowflake, the webhook stream), each with its schedule, last run and
 * error and a Run now button; a form to add one; and a download of any table. Credentials are typed once and never
 * come back (the server only says whether one is saved).
 *
 * Nothing moves when data arrives: the destinations sit in a box of fixed height (each row a fixed height, the box
 * scrolls), the add form's five target panels share one grid cell so the tallest sets the height, and every status is
 * written in place into text that is already there.
 */
import { api, authHeaders } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'

type Kind = 'folder' | 'postgres' | 'bigquery' | 'snowflake' | 'webhook'
type Schedule = 'manual' | 'stream' | 'hourly' | 'daily'
interface Last { at: string; ok: boolean; ms: number; rows: Record<string, number>; error?: string }
interface Dest {
  id: string; label: string; enabled: boolean; schedule: Schedule; hour: number; target: { kind: Kind } & Record<string, unknown>
  secrets: { password: boolean; key: boolean; passphrase: boolean }; last: Last | null; lastOk: string | null; running: boolean
}
interface Overview { schema: { version: number; tables: { name: string; kind: string }[] }; destinations: Dest[] }

export const analyticsApi = {
  get: () => api.json<Overview>('/api/analytics', 'GET'),
  add: (body: unknown) => api.json<Dest>('/api/analytics/destinations', 'POST', body),
  patch: (id: string, body: unknown) => api.json<Dest>(`/api/analytics/destinations/${id}`, 'PATCH', body),
  remove: (id: string) => api.json<unknown>(`/api/analytics/destinations/${id}`, 'DELETE'),
  run: (id: string, full: boolean) => api.json<{ result: { ok: boolean; error?: string }; destination: Dest }>(`/api/analytics/destinations/${id}/run`, 'POST', { full }),
}

const KIND_TEXT: Record<Kind, string> = { folder: 'Folder of files', postgres: 'PostgreSQL', bigquery: 'BigQuery', snowflake: 'Snowflake', webhook: 'Webhook stream' }
const SCHEDULE_TEXT: Record<Schedule, string> = { manual: 'Only when I run it', stream: 'As it happens', hourly: 'Every hour', daily: 'Every day' }

function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

function lastText(d: Dest): { text: string; state: string } {
  if (d.running) return { text: 'Running now', state: 'running' }
  if (!d.last) return { text: 'Never run', state: 'none' }
  const when = new Date(d.last.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  if (!d.last.ok) return { text: `Failed ${when}: ${d.last.error ?? 'unknown error'}`, state: 'error' }
  const n = Object.values(d.last.rows).reduce((a, b) => a + b, 0)
  return { text: `Last run ${when}: ${n} ${n === 1 ? 'row' : 'rows'} sent`, state: 'ok' }
}

function targetText(d: Dest): string {
  const t = d.target
  if (t.kind === 'folder') return `Folder ${String(t['path'])} as ${String(t['format']).toUpperCase()}`
  if (t.kind === 'postgres') return `PostgreSQL ${String(t['host'])}/${String(t['database'])}`
  if (t.kind === 'bigquery') return `BigQuery ${String(t['project'])}.${String(t['dataset'])}`
  if (t.kind === 'snowflake') return `Snowflake ${String(t['account'])} ${String(t['database'])}.${String(t['schema'])}`
  return 'Webhooks listening to the analytics event'
}

const row = (label: string, hint: string, ...controls: (Node | null)[]): HTMLElement =>
  h('div', { class: 'settings-row an-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), ...controls)

const field = (label: string, key: string, input: HTMLElement): HTMLElement =>
  h('label', { class: 'an-field', 'data-an-label': key }, h('span', {}, label), input)

function input(key: string, placeholder = '', type = 'text'): HTMLInputElement {
  return h('input', { class: 'an-input', type, 'data-an-field': key, placeholder, autocomplete: 'off', spellcheck: 'false', 'aria-label': key }) as HTMLInputElement
}

function select(key: string, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'an-select', 'data-an-field': key, 'aria-label': key }, ...options.map(([v, t]) => h('option', { value: v }, t))) as HTMLSelectElement
}

function secretArea(key: string, placeholder: string): HTMLTextAreaElement {
  return h('textarea', { class: 'an-input an-area', 'data-an-field': key, placeholder, autocomplete: 'off', spellcheck: 'false', rows: '3', 'aria-label': key }) as HTMLTextAreaElement
}

function settingsPage(): HTMLElement {
  const message = h('p', { class: 'settings-note an-message', 'data-an-message': '', role: 'status' }, ' ')
  const say = (text: string): void => setText(message, text || ' ')

  // ---- download a table ----
  const table = h('select', { class: 'an-select', 'data-an-table': '', 'aria-label': 'Table' }, h('option', { value: 'fact_views' }, 'fact_views')) as HTMLSelectElement
  const format = h('select', { class: 'an-select an-narrow', 'data-an-format': '', 'aria-label': 'Format' }, h('option', { value: 'csv' }, 'CSV'), h('option', { value: 'ndjson' }, 'NDJSON')) as HTMLSelectElement
  const download = h('button', { type: 'button', class: 'btn an-btn', 'data-an-download': '' }, icon('download', 14), h('span', {}, 'Download')) as HTMLButtonElement

  // ---- the destinations ----
  const list = h('div', { class: 'an-list', 'data-an-list': '' })
  const empty = h('p', { class: 'an-empty', 'data-an-empty': '' }, 'No destination yet. Add one below.')
  list.append(empty)
  const items = new Map<string, { root: HTMLElement; label: HTMLElement; meta: HTMLElement; status: HTMLElement; schedule: HTMLSelectElement; run: HTMLButtonElement; remove: HTMLButtonElement }>()
  const busy = new Set<string>()

  const paintItem = (d: Dest): void => {
    const it = items.get(d.id)
    if (!it) return
    const { text, state } = lastText(d)
    setText(it.label, d.label)
    setText(it.meta, `${targetText(d)}${d.secrets.password || d.secrets.key ? ', credentials saved' : ''}`)
    setText(it.status, text)
    it.status.title = text
    it.root.dataset['anState'] = state
    if (it.schedule.value !== d.schedule) it.schedule.value = d.schedule
    const working = d.running || busy.has(d.id)
    setText(it.run, working ? 'Running' : 'Run now')
    it.run.disabled = working
  }

  const makeItem = (d: Dest): void => {
    const label = h('strong', { class: 'an-item-label' }, d.label)
    const meta = h('span', { class: 'an-item-meta' }, ' ')
    const status = h('span', { class: 'an-item-status', 'data-an-status': d.id }, ' ')
    const schedule = h('select', { class: 'an-select an-schedule', 'data-an-schedule': d.id, 'aria-label': 'Schedule' }, ...(Object.keys(SCHEDULE_TEXT) as Schedule[]).map((s) => h('option', { value: s }, SCHEDULE_TEXT[s]))) as HTMLSelectElement
    const run = h('button', { type: 'button', class: 'btn an-btn', 'data-an-run': d.id }, 'Run now') as HTMLButtonElement
    const remove = h('button', { type: 'button', class: 'btn btn-ghost an-btn', 'data-an-remove': d.id, 'aria-label': 'Remove destination' }, icon('trash', 14)) as HTMLButtonElement
    const root = h('div', { class: 'an-item', 'data-an-item': d.id, 'data-an-state': 'none' },
      h('div', { class: 'an-item-text' }, label, meta, status), h('div', { class: 'an-item-controls' }, schedule, run, remove))
    schedule.addEventListener('change', () => {
      void analyticsApi.patch(d.id, { schedule: schedule.value }).then(paintOne, (e: Error) => say(e.message))
    })
    run.addEventListener('click', () => void runNow(d.id))
    remove.addEventListener('click', () => {
      void analyticsApi.remove(d.id).then(() => { drop(d.id); say(`Removed ${label.textContent ?? 'the destination'}.`) }, (e: Error) => say(e.message))
    })
    items.set(d.id, { root, label, meta, status, schedule, run, remove })
    list.append(root)
  }
  const drop = (id: string): void => {
    items.get(id)?.root.remove()
    items.delete(id)
    empty.hidden = items.size > 0
  }
  const paintOne = (d: Dest): void => {
    if (!items.has(d.id)) makeItem(d)
    empty.hidden = true
    paintItem(d)
  }
  const paint = (o: Overview): void => {
    const names = o.schema.tables.map((t) => t.name)
    if (table.options.length !== names.length) {
      const keep = table.value
      table.replaceChildren(...names.map((n) => h('option', { value: n }, n)))
      table.value = names.includes(keep) ? keep : names[0] ?? ''
    }
    const ids = new Set(o.destinations.map((d) => d.id))
    for (const id of [...items.keys()]) if (!ids.has(id)) drop(id)
    for (const d of o.destinations) paintOne(d)
    empty.hidden = items.size > 0
  }
  const runNow = async (id: string): Promise<void> => {
    busy.add(id)
    const it = items.get(id)
    if (it) { setText(it.run, 'Running'); it.run.disabled = true }
    say('Sending...')
    try {
      const out = await analyticsApi.run(id, false)
      busy.delete(id)
      paintOne(out.destination)
      say(out.result.ok ? 'Done.' : (out.result.error ?? 'The run failed.'))
    } catch (e) {
      busy.delete(id)
      say((e as Error).message)
      void load()
    }
  }

  // ---- the add form ----
  const kind = select('kind', (Object.keys(KIND_TEXT) as Kind[]).map((k) => [k, KIND_TEXT[k]]))
  const label = input('label', 'A name for it')
  const schedule = select('schedule', (Object.keys(SCHEDULE_TEXT) as Schedule[]).map((s) => [s, SCHEDULE_TEXT[s]]))
  const save = h('button', { type: 'button', class: 'btn an-btn', 'data-an-save': '' }, 'Add destination') as HTMLButtonElement

  const f = {
    folderPath: input('folder.path', '/Users/you/Documents/formrec-analytics'),
    folderFormat: select('folder.format', [['csv', 'CSV'], ['ndjson', 'NDJSON']]),
    pgHost: input('postgres.host', 'db.example.com'), pgPort: input('postgres.port', '5432', 'number'), pgDatabase: input('postgres.database', 'analytics'),
    pgUser: input('postgres.user', 'formrec'), pgSchema: input('postgres.schema', 'formrec'), pgPassword: input('postgres.password', 'Password', 'password'),
    pgTls: select('postgres.tls', [['verify', 'Encrypted, certificate checked'], ['encrypt', 'Encrypted, not checked'], ['off', 'Off (this computer only)']]),
    bqProject: input('bigquery.project', 'my-project-123'), bqDataset: input('bigquery.dataset', 'formrec'), bqLocation: input('bigquery.location', 'US'),
    bqKey: secretArea('bigquery.key', 'Paste the service account JSON key'),
    sfAccount: input('snowflake.account', 'myorg-myaccount'), sfUser: input('snowflake.user', 'FORMREC'), sfDatabase: input('snowflake.database', 'ANALYTICS'),
    sfSchema: input('snowflake.schema', 'PUBLIC'), sfWarehouse: input('snowflake.warehouse', 'COMPUTE_WH'), sfRole: input('snowflake.role', 'optional'),
    sfKey: secretArea('snowflake.key', 'Paste the private key (PKCS#8 PEM)'), sfPass: input('snowflake.passphrase', 'Key passphrase, if it has one', 'password'),
  }
  const panels = h('div', { class: 'an-panels', 'data-an-panels': '' },
    h('div', { class: 'an-panel', 'data-an-panel': 'folder' },
      field('Folder', 'folder.path', f.folderPath), field('Format', 'folder.format', f.folderFormat),
      h('p', { class: 'settings-note an-panel-note' }, 'New and changed facts go in a new file each run (fact_views-<time>.csv); the dimensions and schema.json are replaced. Use the full path of a folder that exists.')),
    h('div', { class: 'an-panel', 'data-an-panel': 'postgres' },
      field('Host', 'postgres.host', f.pgHost), field('Port', 'postgres.port', f.pgPort), field('Database', 'postgres.database', f.pgDatabase),
      field('User', 'postgres.user', f.pgUser), field('Password', 'postgres.password', f.pgPassword), field('Schema', 'postgres.schema', f.pgSchema), field('TLS', 'postgres.tls', f.pgTls)),
    h('div', { class: 'an-panel', 'data-an-panel': 'bigquery' },
      field('Project', 'bigquery.project', f.bqProject), field('Dataset', 'bigquery.dataset', f.bqDataset), field('Location', 'bigquery.location', f.bqLocation), field('Key', 'bigquery.key', f.bqKey)),
    h('div', { class: 'an-panel', 'data-an-panel': 'snowflake' },
      field('Account', 'snowflake.account', f.sfAccount), field('User', 'snowflake.user', f.sfUser), field('Database', 'snowflake.database', f.sfDatabase),
      field('Schema', 'snowflake.schema', f.sfSchema), field('Warehouse', 'snowflake.warehouse', f.sfWarehouse), field('Role', 'snowflake.role', f.sfRole),
      field('Private key', 'snowflake.key', f.sfKey), field('Passphrase', 'snowflake.passphrase', f.sfPass)),
    h('div', { class: 'an-panel', 'data-an-panel': 'webhook' },
      h('p', { class: 'an-panel-text' }, 'Sends the same rows, as they change, to every webhook that listens to the analytics event. Add the webhook in Integrations and tick analytics; its signature and retries apply. Choose As it happens for a live stream.')),
  )
  const showPanel = (): void => { for (const p of panels.querySelectorAll<HTMLElement>('[data-an-panel]')) p.dataset['active'] = String(p.dataset['anPanel'] === kind.value) }
  kind.addEventListener('change', showPanel)
  showPanel()

  const num = (i: HTMLInputElement): number | undefined => (i.value.trim() === '' ? undefined : Number(i.value))
  const opt = (i: HTMLInputElement | HTMLTextAreaElement): string | undefined => (i.value.trim() === '' ? undefined : i.value.trim())
  const build = (): { target: Record<string, unknown>; secret?: Record<string, string> } => {
    switch (kind.value as Kind) {
      case 'folder': return { target: { kind: 'folder', path: f.folderPath.value.trim(), format: f.folderFormat.value } }
      case 'postgres': return { target: { kind: 'postgres', host: f.pgHost.value.trim(), port: num(f.pgPort), database: f.pgDatabase.value.trim(), user: f.pgUser.value.trim(), schema: opt(f.pgSchema), tls: f.pgTls.value }, secret: { password: f.pgPassword.value } }
      case 'bigquery': return { target: { kind: 'bigquery', project: f.bqProject.value.trim(), dataset: f.bqDataset.value.trim(), location: opt(f.bqLocation) }, secret: { key: f.bqKey.value.trim() } }
      case 'snowflake': return { target: { kind: 'snowflake', account: f.sfAccount.value.trim(), user: f.sfUser.value.trim(), database: f.sfDatabase.value.trim(), schema: opt(f.sfSchema), warehouse: opt(f.sfWarehouse), role: opt(f.sfRole) }, secret: { key: f.sfKey.value.trim(), ...(f.sfPass.value ? { passphrase: f.sfPass.value } : {}) } }
      default: return { target: { kind: 'webhook' } }
    }
  }
  const clearSecrets = (): void => { for (const i of [f.pgPassword, f.bqKey, f.sfKey, f.sfPass]) i.value = '' }
  save.addEventListener('click', () => {
    const { target, secret } = build()
    const body = { label: label.value.trim() || KIND_TEXT[kind.value as Kind], schedule: schedule.value, target, ...(secret ? { secret } : {}) }
    save.disabled = true
    say('Adding...')
    void analyticsApi.add(body).then((d) => { clearSecrets(); label.value = ''; paintOne(d); say('Added. Run it now, or let the schedule do it.') }, (e: Error) => say(e.message)).finally(() => { save.disabled = false })
  })

  download.addEventListener('click', () => {
    download.disabled = true
    say('Preparing...')
    void (async () => {
      const res = await fetch(`/api/analytics/export?table=${encodeURIComponent(table.value)}&format=${format.value}`, { headers: authHeaders() })
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
      const url = URL.createObjectURL(await res.blob())
      const a = h('a', { href: url, download: `${table.value}.${format.value}` }) as HTMLAnchorElement
      document.body.append(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      say(`${res.headers.get('X-FormRec-Rows') ?? '0'} rows downloaded.`)
    })().catch((e: Error) => say(e.message)).finally(() => { download.disabled = false })
  })

  const page = h('div', { class: 'an-settings', 'data-analytics-settings': '' },
    h('div', { class: 'settings-group' },
      row('Download a table', 'Any table now, as a file. Facts have updated_at; dimensions are whole.', h('span', { class: 'an-inline' }, table, format, download))),
    h('div', { class: 'settings-group an-destinations' },
      h('div', { class: 'settings-row an-row an-head' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Destinations'), h('span', {}, 'Where the data goes, when, and how the last run went. Credentials stay on this computer and are never shown again.'))),
      list),
    h('div', { class: 'settings-group an-form' },
      h('div', { class: 'settings-row an-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Add a destination'), h('span', {}, 'The schema is the same everywhere (docs/analytics.md).')), h('span', { class: 'an-inline' }, kind)),
      h('div', { class: 'an-common' }, field('Name', 'label', label), field('Schedule', 'schedule', schedule)),
      panels,
      h('div', { class: 'settings-row an-row an-foot' }, h('span', { class: 'an-inline an-grow' }, save))),
    message,
  )

  let timer: ReturnType<typeof setInterval> | undefined
  const load = async (): Promise<void> => { try { paint(await analyticsApi.get()) } catch { say('Analytics export is not available.') } }
  void load()
  timer = setInterval(() => { if (page.isConnected) void load(); else if (timer) { clearInterval(timer); timer = undefined } }, 5000)
  return page
}

settingsSections.add({
  id: 'analytics-export',
  title: 'Analytics export',
  order: 66,
  icon: () => icon('download', 18),
  render: settingsPage,
})
