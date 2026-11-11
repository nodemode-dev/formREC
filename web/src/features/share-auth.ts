/**
 * The share feature's Settings section "Viewer sign-in" (R3-14, R4-30): the email-link switch (with whether mail is
 * set up), the OpenID Connect providers a viewer can sign in with (Google, Microsoft Entra, Okta, any issuer with
 * discovery; the client secret is write-only: it is sent, never shown, and an empty field keeps the stored one), and
 * the signed-in viewers with a button that signs each out. Rows are drawn into boxes with reserved height and filled
 * in place when the lists arrive.
 */
import { api } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'

type Kind = 'google' | 'microsoft' | 'okta' | 'oidc'
interface ProviderRow { id: string; kind: Kind; name: string; issuer: string; clientId: string; hasSecret: boolean }
interface AuthState { email: { enabled: boolean }; providers: ProviderRow[]; mailReady: boolean }
interface ViewerRow { ref: string; email: string; name: string; via: 'email' | 'oidc' | 'saml'; provider?: string; createdAt: string; lastSeen: string }

const KINDS: [Kind, string, string][] = [
  ['google', 'Google', 'https://accounts.google.com'],
  ['microsoft', 'Microsoft Entra', 'https://login.microsoftonline.com/TENANT-ID/v2.0'],
  ['okta', 'Okta', 'https://YOUR-ORG.okta.com'],
  ['oidc', 'Another OpenID Connect provider', 'https://issuer.example.com'],
]

const authApi = {
  get: () => api.json<AuthState>('/api/share/auth', 'GET'),
  put: (body: unknown) => api.json<AuthState>('/api/share/auth', 'PUT', body),
  viewers: () => api.json<{ viewers: ViewerRow[] }>('/api/share/viewers', 'GET'),
  signOut: (ref: string) => api.json<{ signedOut: number }>(`/api/share/viewers/${encodeURIComponent(ref)}`, 'DELETE'),
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)
}

function settingsPage(): HTMLElement {
  let state: AuthState = { email: { enabled: true }, providers: [], mailReady: false }
  const note = h('p', { class: 'settings-note', 'data-viewer-note': '', role: 'status' }, ' ')
  const emailToggle = h('input', { type: 'checkbox', class: 'sh-toggle', 'data-viewer-email': '' }) as HTMLInputElement
  const mailState = h('span', { class: 'settings-value mono', 'data-viewer-mail': '' }, ' ')
  const list = h('div', { class: 'sh-providers', 'data-viewer-providers': '' })
  const viewers = h('tbody', { 'data-viewer-rows': '' })

  const kind = h('select', { class: 'sh-input', 'data-viewer-new': 'kind' }, ...KINDS.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
  const field = (name: string, placeholder: string, type = 'text'): HTMLInputElement => h('input', { class: 'sh-input', type, 'data-viewer-new': name, placeholder, autocomplete: 'off', maxlength: '300' }) as HTMLInputElement
  const nameIn = field('name', 'Button label, for example Google')
  const issuerIn = field('issuer', KINDS[0]![2])
  const clientIn = field('clientId', 'Client ID')
  const secretIn = field('clientSecret', 'Client secret (kept private, never shown again)', 'password')
  kind.addEventListener('change', () => {
    const k = KINDS.find(([v]) => v === kind.value)!
    issuerIn.placeholder = k[2]
    if (!nameIn.value) nameIn.placeholder = k[1]
  })

  const paint = (): void => {
    emailToggle.checked = state.email.enabled
    mailState.textContent = state.mailReady ? 'Mail is set up' : 'Mail is not set up (Settings, Mail); people shares use one-time codes'
    list.replaceChildren(...state.providers.map((p) => h('div', { class: 'sh-row', 'data-viewer-provider': p.id },
      h('span', { class: 'sh-pill' }, KINDS.find(([v]) => v === p.kind)?.[1] ?? p.kind),
      h('strong', {}, p.name),
      h('span', { class: 'sh-hint mono' }, `${p.issuer} . ${p.hasSecret ? 'secret set' : 'no secret'}`),
      h('button', { type: 'button', class: 'sh-btn is-small is-danger', 'data-viewer-remove': p.id }, 'Remove'))))
  }
  const save = async (providers: unknown[], text: string): Promise<void> => {
    note.textContent = 'Saving...'
    try {
      state = await authApi.put({ email: { enabled: emailToggle.checked }, providers })
      paint()
      note.textContent = text
    } catch (error) {
      note.textContent = (error as Error).message
    }
  }
  const keep = (): unknown[] => state.providers.map((p) => ({ id: p.id, kind: p.kind, name: p.name, issuer: p.issuer, clientId: p.clientId }))
  const paintViewers = (rows: ViewerRow[]): void => {
    viewers.replaceChildren(...rows.map((v) => h('tr', { 'data-viewer-row': v.ref },
      h('td', {}, v.email), h('td', {}, v.name),
      h('td', {}, v.via === 'oidc' ? (v.provider ?? 'OpenID Connect') : v.via === 'saml' ? 'SAML' : 'Email link'),
      h('td', {}, new Date(v.lastSeen).toLocaleString()),
      h('td', {}, h('button', { type: 'button', class: 'sh-btn is-small', 'data-viewer-signout': v.ref }, 'Sign out')))))
  }
  const loadViewers = (): void => { void authApi.viewers().then((r) => paintViewers(r.viewers), () => undefined) }

  const page = h('div', { class: 'sh-settings', 'data-viewer-auth': '' },
    h('div', { class: 'settings-group' },
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Email sign-in links'), h('span', {}, 'A viewer types their email and gets a link that works once for 15 minutes.')), h('span', { class: 'sh-row' }, emailToggle, mailState))),
    h('h4', { class: 'sh-subhead' }, 'OpenID Connect providers'),
    list,
    h('div', { class: 'sh-grid', 'data-viewer-add': '' },
      h('label', { class: 'sh-field' }, h('span', { class: 'sh-label' }, 'Provider'), kind),
      h('label', { class: 'sh-field' }, h('span', { class: 'sh-label' }, 'Button label'), nameIn),
      h('label', { class: 'sh-field is-wide' }, h('span', { class: 'sh-label' }, 'Issuer'), issuerIn),
      h('label', { class: 'sh-field' }, h('span', { class: 'sh-label' }, 'Client ID'), clientIn),
      h('label', { class: 'sh-field' }, h('span', { class: 'sh-label' }, 'Client secret'), secretIn),
      h('p', { class: 'sh-hint is-wide' }, 'Register the redirect address <share address>/s-api/auth/oidc/<label in lower case>/callback with the provider. Only verified email addresses sign in.')),
    h('div', { class: 'sh-row' },
      h('button', { type: 'button', class: 'btn', 'data-viewer-add-go': '' }, icon('shield', 14), 'Add provider'),
      h('button', { type: 'button', class: 'btn primary', 'data-viewer-save': '' }, 'Save sign-in settings')),
    note,
    h('h4', { class: 'sh-subhead' }, 'Signed-in viewers'),
    h('div', { class: 'sh-table-box sh-viewers' },
      h('table', { class: 'sh-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Name'), h('th', {}, 'Signed in with'), h('th', {}, 'Last seen'), h('th', {}, ''))), viewers)),
  )
  page.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const remove = t.closest<HTMLElement>('[data-viewer-remove]')?.dataset['viewerRemove']
    if (remove) void save(keep().filter((p) => (p as { id: string }).id !== remove), 'Removed.')
    const out = t.closest<HTMLElement>('[data-viewer-signout]')?.dataset['viewerSignout']
    if (out) void authApi.signOut(out).then(loadViewers)
    if (t.closest('[data-viewer-save]')) void save(keep(), 'Saved.')
    if (t.closest('[data-viewer-add-go]')) {
      const label = nameIn.value.trim() || KINDS.find(([v]) => v === kind.value)![1]
      const id = slug(label) || kind.value
      if (state.providers.some((p) => p.id === id)) { note.textContent = 'A provider with that label already exists.'; return }
      void save([...keep(), { id, kind: kind.value, name: label, issuer: issuerIn.value.trim(), clientId: clientIn.value.trim(), clientSecret: secretIn.value }], 'Added.').then(() => { secretIn.value = '' })
    }
  })
  void authApi.get().then((s) => { state = s; paint() }, () => { note.textContent = 'Viewer sign-in settings are not available.' })
  loadViewers()
  return page
}

settingsSections.add({
  id: 'viewer-signin',
  title: 'Viewer sign-in',
  order: 31,
  icon: () => icon('shield', 18),
  render: settingsPage,
})
