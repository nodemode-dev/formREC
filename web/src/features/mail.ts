/**
 * Settings, Email: send invitations, one-time codes and notifications from your own email account (SMTP, Gmail or
 * Outlook), with no service in between. The page is built once with Settings (before the first paint) and filled in
 * place from GET /api/mail: the three providers are always on the page (the chosen one is marked, not the only one
 * shown), the result line and the recent list have reserved heights, so nothing moves when the status arrives.
 * Secrets are write-only: a saved one shows as "saved" in the field's placeholder and is never sent back.
 */
import { token } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'

interface MailState {
  configured: boolean
  via?: string
  from?: string
  problem?: string
  settings: {
    provider: string
    from: string
    smtp: { host: string; port: number; security: string; user: string; auth: string; passwordSet: boolean; caSet: boolean }
    gmail: { clientId: string; clientSecretSet: boolean; connected: boolean; email: string }
    outlook: { clientId: string; tenant: string; clientSecretSet: boolean; connected: boolean; email: string }
  }
  recent: { at: string; to: string[]; subject: string; ok: boolean; via?: string; error?: string }[]
  redirectUris?: { gmail: string; outlook: string }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : res.statusText)
  return json
}

function input(key: string, label: string, opts: { type?: string; placeholder?: string } = {}): { el: HTMLInputElement; field: HTMLElement } {
  const el = h('input', { class: 'ml-input', type: opts.type ?? 'text', autocomplete: 'off', spellcheck: 'false', placeholder: opts.placeholder ?? '', 'data-mail-field': key, 'aria-label': label }) as HTMLInputElement
  return { el, field: h('label', { class: 'ml-field' }, h('span', {}, label), el) }
}

function select(key: string, label: string, options: [string, string][]): { el: HTMLSelectElement; field: HTMLElement } {
  const el = h('select', { class: 'ml-input', 'data-mail-field': key, 'aria-label': label }, ...options.map(([v, t]) => h('option', { value: v }, t))) as HTMLSelectElement
  return { el, field: h('label', { class: 'ml-field' }, h('span', {}, label), el) }
}

function render(): HTMLElement {
  const provider = select('provider', 'Send email through', [['none', 'Not set up'], ['smtp', 'My SMTP server'], ['gmail', 'Gmail'], ['outlook', 'Outlook']])
  const from = input('from', 'From', { placeholder: 'You <you@example.com>' })
  const host = input('smtp.host', 'SMTP server', { placeholder: 'smtp.example.com' })
  const port = input('smtp.port', 'Port', { type: 'number', placeholder: '587' })
  const security = select('smtp.security', 'Encryption', [['starttls', 'STARTTLS (587)'], ['tls', 'TLS (465)'], ['none', 'None (this computer only)']])
  const user = input('smtp.user', 'User name')
  const pass = input('smtp.password', 'Password', { type: 'password' })
  const gId = input('gmail.clientId', 'Google OAuth client id', { placeholder: '123-abc.apps.googleusercontent.com' })
  const gSecret = input('gmail.clientSecret', 'Client secret (if it has one)', { type: 'password' })
  const oId = input('outlook.clientId', 'Application (client) id')
  const oTenant = input('outlook.tenant', 'Tenant', { placeholder: 'common' })
  const oSecret = input('outlook.clientSecret', 'Client secret (only for a web app)', { type: 'password' })
  const to = input('test.to', 'Send a test to', { placeholder: 'you@example.com' })

  const result = h('p', { class: 'ml-result', 'data-mail-result': '', 'aria-live': 'polite' }, '')
  const chip = h('span', { class: 'ml-chip', 'data-mail-state': '', 'data-on': 'false' }, 'Not set up')
  const gState = h('span', { class: 'ml-chip', 'data-mail-connected': 'gmail', 'data-on': 'false' }, 'Not connected')
  const oState = h('span', { class: 'ml-chip', 'data-mail-connected': 'outlook', 'data-on': 'false' }, 'Not connected')
  const redirectG = h('code', { class: 'ml-code', 'data-mail-redirect': 'gmail' }, '')
  const redirectO = h('code', { class: 'ml-code', 'data-mail-redirect': 'outlook' }, '')
  const recent = h('ul', { class: 'ml-recent', 'data-mail-recent': '', 'aria-label': 'Recent emails' })

  const say = (text: string, tone = ''): void => { result.textContent = text; result.setAttribute('data-tone', tone) }
  const act = async (work: () => Promise<string | void>): Promise<void> => {
    try {
      const text = await work()
      if (text) say(text, 'ok')
    } catch (error) {
      say((error as Error).message, 'bad')
    }
  }

  const fill = (s: MailState): void => {
    provider.el.value = s.settings.provider
    from.el.value = s.settings.from
    host.el.value = s.settings.smtp.host
    port.el.value = String(s.settings.smtp.port)
    security.el.value = s.settings.smtp.security
    user.el.value = s.settings.smtp.user
    pass.el.value = ''
    pass.el.placeholder = s.settings.smtp.passwordSet ? 'saved' : ''
    gId.el.value = s.settings.gmail.clientId
    gSecret.el.value = ''
    gSecret.el.placeholder = s.settings.gmail.clientSecretSet ? 'saved' : ''
    oId.el.value = s.settings.outlook.clientId
    oTenant.el.value = s.settings.outlook.tenant
    oSecret.el.value = ''
    oSecret.el.placeholder = s.settings.outlook.clientSecretSet ? 'saved' : ''
    chip.textContent = s.configured ? `Ready: ${s.via}${s.from ? `, ${s.from}` : ''}` : (s.problem ?? 'Not set up')
    chip.setAttribute('data-on', String(s.configured))
    gState.textContent = s.settings.gmail.connected ? `Connected${s.settings.gmail.email ? ` as ${s.settings.gmail.email}` : ''}` : 'Not connected'
    gState.setAttribute('data-on', String(s.settings.gmail.connected))
    oState.textContent = s.settings.outlook.connected ? `Connected${s.settings.outlook.email ? ` as ${s.settings.outlook.email}` : ''}` : 'Not connected'
    oState.setAttribute('data-on', String(s.settings.outlook.connected))
    redirectG.textContent = s.redirectUris?.gmail ?? ''
    redirectO.textContent = s.redirectUris?.outlook ?? ''
    for (const group of document.querySelectorAll('[data-mail-group]')) group.setAttribute('data-chosen', String(group.getAttribute('data-mail-group') === s.settings.provider))
    const rows = s.recent.slice(0, 5).map((r) => h('li', { class: 'ml-recent-row', 'data-mail-recent-row': '', 'data-ok': String(r.ok) },
      h('span', { class: 'ml-recent-to' }, r.to.join(', ')),
      h('span', { class: 'ml-recent-what' }, r.ok ? r.subject : `${r.subject}: ${r.error ?? 'not sent'}`)))
    recent.replaceChildren(...(rows.length ? rows : [h('li', { class: 'ml-recent-row ml-empty' }, 'Nothing sent yet.')]))
  }
  const refresh = async (): Promise<void> => { fill(await call<MailState>('/api/mail')) }

  const save = async (): Promise<void> => {
    const smtp: Record<string, unknown> = { host: host.el.value.trim(), security: security.el.value, user: user.el.value }
    if (port.el.value) smtp['port'] = Number(port.el.value)
    if (pass.el.value) smtp['password'] = pass.el.value
    const gmail: Record<string, unknown> = { clientId: gId.el.value.trim() }
    if (gSecret.el.value) gmail['clientSecret'] = gSecret.el.value
    const outlook: Record<string, unknown> = { clientId: oId.el.value.trim(), tenant: oTenant.el.value.trim() || 'common' }
    if (oSecret.el.value) outlook['clientSecret'] = oSecret.el.value
    fill(await call<MailState>('/api/mail/settings', 'PUT', { provider: provider.el.value, from: from.el.value.trim(), smtp, gmail, outlook }))
  }

  const saveButton = h('button', { class: 'btn', type: 'button', 'data-mail-save': '', onclick: () => void act(async () => { await save(); return 'Saved.' }) }, 'Save')
  const testButton = h('button', { class: 'btn', type: 'button', 'data-mail-test': '', onclick: () => void act(async () => {
    await save()
    const r = await call<{ via: string; to: string }>('/api/mail/test', 'POST', { to: to.el.value.trim() })
    await refresh()
    return `Sent through ${r.via} to ${r.to}.`
  }) }, 'Send test')
  const connect = (p: 'gmail' | 'outlook') => h('button', { class: 'btn', type: 'button', 'data-mail-connect': p, onclick: () => void act(async () => {
    await save()
    const started = await call<{ url: string }>('/api/mail/oauth/start', 'POST', { provider: p })
    window.open(started.url, '_blank', 'noopener')
    return 'Finish signing in in the tab that opened, then come back and press Refresh.'
  }) }, icon('external', 14), 'Connect')
  const disconnect = (p: 'gmail' | 'outlook') => h('button', { class: 'btn ml-quiet', type: 'button', 'data-mail-disconnect': p, onclick: () => void act(async () => {
    fill(await call<MailState>(`/api/mail/oauth/${p}`, 'DELETE'))
    return 'Disconnected.'
  }) }, 'Disconnect')
  const refreshButton = h('button', { class: 'btn ml-quiet', type: 'button', 'data-mail-refresh': '', onclick: () => void act(async () => { await refresh(); return 'Updated.' }) }, 'Refresh')

  const root = h('div', { class: 'ml-settings', 'data-mail-settings': '' },
    h('div', { class: 'settings-group ml-group' },
      h('div', { class: 'ml-head' }, h('strong', {}, 'Email from your own account'), chip),
      h('p', { class: 'settings-note' }, 'FormREC sends invitations to the people of a shared recording (with its animated picture), their one-time codes, and comment and view notices straight from your account. Nothing goes through a FormREC or third-party service. Webhooks stay available in Integrations.'),
      h('div', { class: 'ml-fields' }, provider.field, from.field)),
    h('div', { class: 'settings-group ml-group', 'data-mail-group': 'smtp', 'data-chosen': 'false' },
      h('div', { class: 'ml-head' }, h('strong', {}, 'SMTP server')),
      h('div', { class: 'ml-fields' }, host.field, port.field, security.field, user.field, pass.field),
      h('p', { class: 'settings-note' }, 'Certificates are always checked. Use an app password where your provider offers one.')),
    h('div', { class: 'settings-group ml-group', 'data-mail-group': 'gmail', 'data-chosen': 'false' },
      h('div', { class: 'ml-head' }, h('strong', {}, 'Gmail'), gState),
      h('p', { class: 'settings-note' }, 'Bring your own Google OAuth client: in Google Cloud create a client of type Desktop app, turn on the Gmail API, and paste its id here. FormREC asks only to send mail (gmail.send).'),
      h('div', { class: 'ml-fields' }, gId.field, gSecret.field),
      h('p', { class: 'settings-note' }, 'Redirect (Desktop clients accept it automatically): ', redirectG),
      h('div', { class: 'ml-buttons' }, connect('gmail'), disconnect('gmail'))),
    h('div', { class: 'settings-group ml-group', 'data-mail-group': 'outlook', 'data-chosen': 'false' },
      h('div', { class: 'ml-head' }, h('strong', {}, 'Outlook'), oState),
      h('p', { class: 'settings-note' }, 'Bring your own Microsoft app registration (Mobile and desktop platform), with the delegated permission Mail.Send, and paste its id here. Register this redirect:'),
      h('div', { class: 'ml-fields' }, oId.field, oTenant.field, oSecret.field),
      h('p', { class: 'settings-note' }, redirectO),
      h('div', { class: 'ml-buttons' }, connect('outlook'), disconnect('outlook'))),
    h('div', { class: 'settings-group ml-group' },
      h('div', { class: 'ml-fields' }, to.field),
      h('div', { class: 'ml-buttons' }, saveButton, testButton, refreshButton),
      result),
    recent)

  const watch = (): void => {
    const dialog = root.closest('dialog')
    if (!dialog) return
    new MutationObserver(() => { if (dialog.open) void refresh().catch(() => undefined) }).observe(dialog, { attributes: true, attributeFilter: ['open'] })
  }
  queueMicrotask(watch)
  return root
}

settingsSections.add({ id: 'mail', title: 'Email', order: 55, icon: () => icon('external', 18), render })
