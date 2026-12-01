/**
 * The zoom feature's client: the Zoom block of Settings, Integrations (zoomSettings, drawn by integrations-settings.ts):
 * connect (Server-to-Server OAuth, or a General app with PKCE in the browser), the auto-import switch, the last check
 * and the last error, and a picker of cloud meetings (30 a page) to import by hand. Everything is built once and filled
 * in place afterwards in boxes of reserved height, so nothing moves (zero layout shift). Secrets are write-only: the
 * field is empty and says "set" when the server has one.
 */
import { api } from '../api.js'
import { h } from '../dom.js'
import { toggle } from '../view-kit.js'

interface ZoomState {
  method: 's2s' | 'oauth'
  accountId?: string
  clientId?: string
  userId: string
  scope: 'user' | 'account'
  autoImport: boolean
  pollMinutes: number
  connectedAt?: string
  lastCheck?: string
  lastError?: { at: string; message: string }
  hasSecret: boolean
  connected: boolean
  imported: number
}
interface Meeting { uuid: string; topic: string; startTime: string; durationMinutes: number; hasVideo: boolean; transcript: boolean; chat: boolean; audio: boolean; imported: boolean; recordingId?: string }
interface Page { meetings: Meeting[]; nextPageToken?: string }
interface Check { found: number; imported: { status: string }[]; errors: string[] }

const zoomApi = {
  state: () => api.json<ZoomState>('/api/zoom', 'GET'),
  save: (body: Record<string, unknown>) => api.json<ZoomState>('/api/zoom/settings', 'PUT', body),
  test: () => api.json<ZoomState>('/api/zoom/test', 'POST', {}),
  connect: () => api.json<{ authUrl: string }>('/api/zoom/connect', 'POST', {}),
  signIn: () => api.json<{ state: string; error?: string }>('/api/zoom/connect', 'GET'),
  disconnect: () => api.json<ZoomState>('/api/zoom', 'DELETE'),
  page: (from: string, to: string, next?: string) => api.json<Page>(`/api/zoom/recordings?from=${from}&to=${to}${next ? `&next=${encodeURIComponent(next)}` : ''}`, 'GET'),
  import: (uuids: string[]) => api.json<{ imported: { topic: string }[]; skipped: unknown[]; errors: { message: string }[] }>('/api/zoom/import', 'POST', { uuids }),
  check: () => api.json<Check>('/api/zoom/check', 'POST', {}),
}

const PAGE = 30
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const set = (el: Element | null, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text
}
const row = (label: string, hint: string, control: Node): HTMLElement =>
  h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)

function field(name: string, label: string, attrs: Record<string, string> = {}): HTMLInputElement {
  return h('input', { class: 'zm-input', 'data-zoom-field': name, 'aria-label': label, autocomplete: 'off', spellcheck: 'false', ...attrs }) as HTMLInputElement
}

function select(name: string, label: string, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'zm-input', 'data-zoom-field': name, 'aria-label': label }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
}

export function zoomSettings(): HTMLElement {
  const method = select('method', 'Connection method', [['s2s', 'Server-to-Server OAuth app'], ['oauth', 'General app (OAuth with PKCE)']])
  const account = field('accountId', 'Account ID', { placeholder: 'Account ID of your Server-to-Server app' })
  const client = field('clientId', 'Client ID', { placeholder: 'Client ID' })
  const secret = field('clientSecret', 'Client secret (write-only)', { type: 'password', placeholder: 'Client secret' })
  const user = field('userId', 'Zoom user', { placeholder: 'me, or an email or user id' })
  const scope = select('scope', 'Whose recordings', [['user', 'This user\'s cloud recordings'], ['account', 'Every user in the account (Master API)']])
  const poll = field('pollMinutes', 'Check every this many minutes', { type: 'number', min: '1', max: '1440' })
  poll.classList.add('zm-narrow')
  const auto = h('input', { type: 'checkbox', 'data-zoom-auto': '', 'aria-label': 'Auto-import new Zoom recordings' }) as HTMLInputElement
  const status = h('span', { class: 'settings-value', 'data-zoom-status': '' }, 'Not connected')
  const last = h('span', { class: 'settings-value', 'data-zoom-last-check': '' }, 'Never')
  const errorLine = h('p', { class: 'settings-note zm-line', 'data-zoom-error': '', role: 'status' }, ' ')
  const note = h('p', { class: 'settings-note zm-line', 'data-zoom-note': '', role: 'status' }, ' ')
  const saveBtn = h('button', { type: 'button', class: 'btn', 'data-zoom-save': '' }, 'Save') as HTMLButtonElement
  const connectBtn = h('button', { type: 'button', class: 'btn primary', 'data-zoom-connect': '' }, 'Connect') as HTMLButtonElement
  const checkBtn = h('button', { type: 'button', class: 'btn', 'data-zoom-check': '' }, 'Check now') as HTMLButtonElement
  const offBtn = h('button', { type: 'button', class: 'btn', 'data-zoom-disconnect': '' }, 'Disconnect') as HTMLButtonElement

  const to0 = day(Date.now())
  const from = h('input', { class: 'zm-input zm-date', type: 'date', value: day(Date.now() - 29 * 86_400_000), 'data-zoom-from': '', 'aria-label': 'From' }) as HTMLInputElement
  const to = h('input', { class: 'zm-input zm-date', type: 'date', value: to0, 'data-zoom-to': '', 'aria-label': 'To' }) as HTMLInputElement
  const loadBtn = h('button', { type: 'button', class: 'btn', 'data-zoom-load': '' }, 'Load') as HTMLButtonElement
  const moreBtn = h('button', { type: 'button', class: 'btn', 'data-zoom-more': '', disabled: true }, `Next ${PAGE}`) as HTMLButtonElement
  const importBtn = h('button', { type: 'button', class: 'btn primary', 'data-zoom-import': '', disabled: true }, 'Import selected') as HTMLButtonElement
  const list = h('ul', { class: 'zm-list', 'data-zoom-meetings': '' }, h('li', { class: 'zm-empty' }, 'Connect Zoom, then load your cloud recordings.'))
  let next: string | undefined

  const fields: Record<string, HTMLInputElement | HTMLSelectElement> = { method, accountId: account, clientId: client, userId: user, scope, pollMinutes: poll }
  const applyMethod = (): void => {
    const s2s = method.value === 's2s'
    account.disabled = !s2s
    secret.disabled = false
    connectBtn.textContent = s2s ? 'Connect' : 'Sign in with Zoom'
  }
  method.addEventListener('change', applyMethod)

  const paint = (s: ZoomState): void => {
    method.value = s.method
    if (document.activeElement !== account) account.value = s.accountId ?? ''
    if (document.activeElement !== client) client.value = s.clientId ?? ''
    if (document.activeElement !== user) user.value = s.userId
    scope.value = s.scope
    if (document.activeElement !== poll) poll.value = String(s.pollMinutes)
    secret.placeholder = s.hasSecret ? 'Set (write-only, type to replace)' : 'Client secret'
    auto.checked = s.autoImport
    set(status, s.connected ? `Connected${s.connectedAt ? ` since ${new Date(s.connectedAt).toLocaleDateString()}` : ''}; ${s.imported} imported` : 'Not connected')
    set(last, s.lastCheck ? new Date(s.lastCheck).toLocaleString() : 'Never')
    set(errorLine, s.lastError ? `Last error (${new Date(s.lastError.at).toLocaleString()}): ${s.lastError.message}` : ' ')
    errorLine.dataset['tone'] = s.lastError ? 'bad' : 'none'
    offBtn.disabled = !s.connected && !s.clientId
    checkBtn.disabled = !s.connected
    loadBtn.disabled = !s.connected
    applyMethod()
  }
  const load = (): Promise<void> => zoomApi.state().then(paint, (e: Error) => set(note, e.message))
  const run = (busy: string, work: () => Promise<string>): void => {
    set(note, busy)
    work().then((done) => { set(note, done); return load() }, (e: Error) => { set(note, e.message); return load() }).catch(() => undefined)
  }

  const values = (): Record<string, unknown> => {
    const body: Record<string, unknown> = {}
    for (const [k, el] of Object.entries(fields)) {
      if (el.disabled || el.value === '') continue
      body[k] = k === 'pollMinutes' ? Number(el.value) : el.value
    }
    if (secret.value) body['clientSecret'] = secret.value
    return body
  }
  const persist = async (): Promise<void> => { await zoomApi.save(values()); secret.value = '' }

  saveBtn.addEventListener('click', () => run('Saving...', async () => { await persist(); return 'Saved.' }))
  auto.addEventListener('change', () => run('Saving...', async () => { await zoomApi.save({ autoImport: auto.checked }); return auto.checked ? 'New recordings will be imported while FormREC runs.' : 'Auto-import is off.' }))
  connectBtn.addEventListener('click', () => run('Connecting...', async () => {
    await persist()
    if (method.value === 's2s') { await zoomApi.test(); return 'Connected.' }
    const { authUrl } = await zoomApi.connect()
    window.open(authUrl, '_blank', 'noopener')
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      const p = await zoomApi.signIn()
      if (p.state === 'done') return 'Connected.'
      if (p.state === 'failed') throw new Error(p.error ?? 'the sign-in failed')
    }
    throw new Error('the sign-in was not finished')
  }))
  offBtn.addEventListener('click', () => {
    if (!confirm('Disconnect Zoom? The app\'s ids, the secret and the tokens are forgotten here; recordings already imported stay in your library.')) return
    run('Disconnecting...', async () => { await zoomApi.disconnect(); return 'Disconnected.' })
  })
  checkBtn.addEventListener('click', () => run('Checking Zoom...', async () => {
    const r = await zoomApi.check()
    return r.errors.length ? r.errors[0]! : `Checked: ${r.imported.filter((o) => o.status === 'imported').length} imported.`
  }))

  const drawRows = (meetings: Meeting[], append: boolean): void => {
    const rows = meetings.map((m) => {
      const pick = h('input', { type: 'checkbox', 'data-zoom-pick': m.uuid, disabled: m.imported || !m.hasVideo, 'aria-label': `Import ${m.topic}` })
      const what = [m.transcript ? 'transcript' : '', m.chat ? 'chat' : '', m.audio ? 'audio' : ''].filter(Boolean).join(', ')
      return h('li', { class: 'zm-item', 'data-zoom-item': m.uuid, 'data-imported': String(m.imported) },
        pick,
        h('div', { class: 'zm-item-main' },
          h('strong', {}, m.topic || 'Zoom meeting'),
          h('span', {}, `${new Date(m.startTime).toLocaleString()}, ${m.durationMinutes} min${what ? `, with ${what}` : ''}`)),
        m.imported && m.recordingId
          ? h('a', { class: 'zm-tag', href: `#/f/${encodeURIComponent(m.recordingId)}` }, 'Imported')
          : h('span', { class: 'zm-tag', 'data-ready': String(m.hasVideo) }, m.hasVideo ? 'On Zoom' : 'Processing'))
    })
    const empty = h('li', { class: 'zm-empty' }, 'No cloud recordings in these dates.')
    if (append) list.querySelector('.zm-empty')?.remove()
    if (append) list.append(...rows)
    else list.replaceChildren(...(rows.length ? rows : [empty]))
  }
  const loadPage = (more: boolean): void => {
    set(note, 'Loading...')
    loadBtn.disabled = true
    zoomApi.page(from.value, to.value, more ? next : undefined).then((p) => {
      next = p.nextPageToken
      drawRows(p.meetings, more)
      moreBtn.disabled = !next
      set(note, `${list.querySelectorAll('[data-zoom-item]').length} meetings shown.`)
    }, (e: Error) => { set(note, e.message) }).finally(() => { loadBtn.disabled = false; void load() })
  }
  loadBtn.addEventListener('click', () => loadPage(false))
  moreBtn.addEventListener('click', () => loadPage(true))
  list.addEventListener('change', () => { importBtn.disabled = !list.querySelector('[data-zoom-pick]:checked') })
  importBtn.addEventListener('click', () => {
    const uuids = [...list.querySelectorAll<HTMLInputElement>('[data-zoom-pick]:checked')].map((i) => i.dataset['zoomPick']!)
    importBtn.disabled = true
    run(`Importing ${uuids.length}...`, async () => {
      const r = await zoomApi.import(uuids)
      loadPage(false)
      return r.errors.length ? `${r.imported.length} imported; ${r.errors[0]!.message}` : `${r.imported.length} imported.`
    })
  })

  const page = h('div', { class: 'zm-settings', 'data-zoom-settings': '' },
    h('h4', { class: 'ig-subhead' }, 'Zoom cloud recordings'),
    h('p', { class: 'settings-note' }, 'Import meetings recorded to the Zoom cloud with your own Zoom app. A Server-to-Server OAuth app needs the account id, client id and secret and the scope recording:read:admin (or recording:read); a General app signs in with PKCE and lists http://127.0.0.1/ as a redirect URL. The video, transcript, chat and audio come to this computer; the secret stays in your data folder and is never shown again.'),
    h('div', { class: 'settings-group' },
      row('Method', 'How FormREC signs in to your Zoom app.', method),
      row('Account ID', 'Server-to-Server app only.', account),
      row('Client ID', 'From your app in the Zoom App Marketplace.', client),
      row('Client secret', 'Write-only.', secret),
      row('Zoom user', 'Whose recordings: me, an email or a user id.', user),
      row('Recordings of', 'The Master API lists a whole account and needs its scope.', scope),
      row('Status', '', status)),
    h('div', { class: 'zm-actions' }, saveBtn, connectBtn, checkBtn, offBtn),
    h('div', { class: 'settings-group' },
      row('Auto-import', 'Import recordings made after you turn this on, while FormREC runs.', h('span', { class: 'rv ig-switch' }, toggle(auto))),
      row('Check every', 'Minutes between checks.', poll),
      row('Last check', '', last)),
    errorLine,
    note,
    h('div', { class: 'zm-picker' },
      h('div', { class: 'zm-pick-bar' }, h('label', { class: 'zm-date-label' }, h('span', {}, 'From'), from), h('label', { class: 'zm-date-label' }, h('span', {}, 'To'), to), loadBtn, moreBtn, importBtn),
      list),
  )
  applyMethod()
  void load()
  return page
}
