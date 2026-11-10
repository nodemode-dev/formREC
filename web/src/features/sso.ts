/**
 * The "SSO and provisioning" Settings section (R4-42, R4-35, R4-24): for a team that runs a relay (docs/relay.md).
 *  - Domains: claim a domain, prove it with a DNS TXT record or an email to admin@ (and the like), see the method and date.
 *  - Single sign-on per verified domain: an OpenID Connect connection (Okta, Microsoft Entra, Google Workspace or any
 *    issuer with discovery), the ID token claim that names the role, the default role, Domain Capture and Enforce SSO.
 *    SAML is not offered: say so plainly in the section.
 *  - SCIM: the base URL, the bearer token (shown once, on create or rotate), the default role and the group to role map.
 * Everything is built once, with every row present and a box of fixed height for the list, and then filled in place, so
 * nothing moves when the relay answers (zero layout shift). It talks to /api/relay/sso/..., which passes to the relay.
 */
import { api } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'

interface DomainRow {
  domain: string
  status: 'pending' | 'verified'
  method?: string
  verifiedAt?: string
  verifiedBy?: string
  challenge?: { dnsName: string; dnsValue: string; emailAddresses: string[] }
  redirectUri?: string
  sso: { configured: boolean; kind?: string; name?: string; issuer?: string; clientId?: string; hasSecret: boolean; roleClaim: string; defaultRole: string; capture: boolean; enforce: boolean; lastSignInAt?: string }
}
interface ScimView { enabled: boolean; baseUrl: string; createdAt?: string; rotatedAt?: string; lastUsedAt?: string; defaultRole: string; groupRoles: Record<string, string>; users: number; groups: number }
interface SsoState { relay: string; domains: DomainRow[]; scim: ScimView }

const call = <T>(path: string, method = 'GET', body?: unknown): Promise<T> => api.json<T>(`/api/relay/sso${path}`, method, body)

const set = (el: Element, text: string): void => {
  if (el.textContent !== text) el.textContent = text
}

const ROLES: [string, string][] = [['viewer', 'Viewer'], ['creator', 'Creator'], ['admin', 'Admin']]
const KINDS: [string, string][] = [['okta', 'Okta'], ['microsoft', 'Microsoft Entra'], ['google', 'Google Workspace'], ['oidc', 'Other OpenID Connect']]

function select(attr: string, label: string, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'so-input', [attr]: '', 'aria-label': label }, ...options.map(([v, t]) => h('option', { value: v }, t))) as HTMLSelectElement
}

function input(attr: string, label: string, extra: Record<string, string> = {}): HTMLInputElement {
  return h('input', { class: 'so-input', [attr]: '', 'aria-label': label, autocomplete: 'off', spellcheck: 'false', ...extra }) as HTMLInputElement
}

function check(attr: string, label: string): HTMLInputElement {
  return h('input', { type: 'checkbox', class: 'so-check', [attr]: '', 'aria-label': label }) as HTMLInputElement
}

function row(label: string, hint: string, ...controls: HTMLElement[]): HTMLElement {
  return h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), ...controls)
}

function button(attr: string, text: string, primary = false): HTMLButtonElement {
  return h('button', { type: 'button', class: primary ? 'btn primary' : 'btn', [attr]: '' }, text) as HTMLButtonElement
}

const dateOf = (iso?: string): string => (iso ? new Date(iso).toLocaleDateString() : '')

function parseGroupRoles(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^\s*(.+?)\s*=\s*(admin|creator|viewer)\s*$/i.exec(line)
    if (m) out[m[1]!] = m[2]!.toLowerCase()
  }
  return out
}

function settingsPage(): HTMLElement {
  let state: SsoState | undefined
  let picked = ''
  const note = h('p', { class: 'settings-note so-note', 'data-sso-note': '', role: 'status' }, ' ')
  const newDomain = input('data-sso-new-domain', 'Domain to claim', { placeholder: 'acme.com', maxlength: '253' })
  const addBtn = button('data-sso-add', 'Add domain', true)
  const list = h('ul', { class: 'so-list', 'data-sso-domains': '' })
  const challenge = h('p', { class: 'settings-note so-challenge so-mono', 'data-sso-challenge': '' }, ' ')
  const emailLocal = select('data-sso-email-local', 'Address to email', ['admin', 'administrator', 'hostmaster', 'postmaster', 'webmaster'].map((v) => [v, `${v}@`]))
  const dnsBtn = button('data-sso-verify-dns', 'Check DNS record')
  const mailBtn = button('data-sso-verify-email', 'Send email')

  const kind = select('data-sso-kind', 'Provider', KINDS)
  const name = input('data-sso-name', 'Button label', { placeholder: 'Acme Okta', maxlength: '60' })
  const issuer = input('data-sso-issuer', 'Issuer', { placeholder: 'https://acme.okta.com', maxlength: '300' })
  const clientId = input('data-sso-client-id', 'Client ID', { maxlength: '300' })
  const clientSecret = input('data-sso-client-secret', 'Client secret', { type: 'password', maxlength: '500', placeholder: 'Not set' })
  const roleClaim = input('data-sso-role-claim', 'Role claim', { placeholder: 'formrecRole', maxlength: '80' })
  const defaultRole = select('data-sso-default-role', 'Default role', ROLES)
  const capture = check('data-sso-capture', 'Domain Capture')
  const enforce = check('data-sso-enforce', 'Enforce SSO')
  const redirect = input('data-sso-redirect', 'Redirect URI', { readonly: '' })
  const saveBtn = button('data-sso-save', 'Save connection', true)
  const dropBtn = button('data-sso-drop', 'Remove connection')

  const scimUrl = input('data-scim-url', 'SCIM base URL', { readonly: '' })
  const scimToken = input('data-scim-token', 'SCIM token', { readonly: '', placeholder: 'Shown once when you create or rotate it' })
  const scimStatus = h('span', { class: 'settings-value so-mono', 'data-scim-status': '' }, 'Off')
  const rotateBtn = button('data-scim-rotate', 'Create token', true)
  const offBtn = button('data-scim-off', 'Turn off')
  const copyBtn = button('data-scim-copy', 'Copy')
  const scimRole = select('data-scim-default-role', 'SCIM default role', ROLES)
  const groupMap = h('textarea', { class: 'so-input so-area', 'data-scim-groups': '', 'aria-label': 'Group to role map', rows: '3', spellcheck: 'false', placeholder: 'FormRec Admins = admin' }) as HTMLTextAreaElement
  const scimSave = button('data-scim-save', 'Save role mapping')

  const page = h('div', { class: 'so-settings', 'data-sso-settings': '' },
    h('p', { class: 'settings-note' }, 'For teams that run a relay. Single sign-on uses OpenID Connect, which Okta, Microsoft Entra and Google Workspace all offer; SAML is not supported. SCIM 2.0 provisions and deprovisions people from your identity provider; deactivating someone ends their sessions on the relay at once, and the change reaches this computer on the next sync.'),
    h('h4', { class: 'so-subhead' }, 'Domains'),
    row('Claim a domain', 'Prove you own it with a DNS TXT record, or an email to a role address at the domain.', newDomain, addBtn),
    list,
    challenge,
    row('Verify', 'The selected domain. DNS is checked by the relay now; email sends a one-time link.', dnsBtn, emailLocal, mailBtn),
    h('h4', { class: 'so-subhead' }, 'Single sign-on for the selected domain'),
    row('Provider', 'Okta, Microsoft Entra, Google Workspace or any issuer with discovery.', kind),
    row('Button label', 'Shown to people signing in.', name),
    row('Issuer', 'https address; the relay reads its discovery document.', issuer),
    row('Client ID', 'From the application you created at the provider.', clientId),
    row('Client secret', 'Write-only: leave empty to keep the stored one.', clientSecret),
    row('Redirect URI', 'Give this to the provider.', redirect),
    row('Role claim', 'The ID token claim naming the role: default, creator, viewer or admin.', roleClaim),
    row('Default role', 'For people whose token carries no role.', defaultRole),
    row('Domain Capture', 'People who sign in through this domain join the workspace automatically.', capture),
    row('Enforce SSO', 'Refuse email-link sign-in for this domain. Needs one successful SSO sign-in first.', enforce),
    h('div', { class: 'so-actions' }, saveBtn, dropBtn),
    h('h4', { class: 'so-subhead' }, 'SCIM provisioning'),
    row('Status', 'Whether the relay accepts SCIM.', scimStatus),
    row('Base URL', 'Paste into your identity provider.', scimUrl, copyBtn),
    row('Bearer token', 'Hashed on the relay; rotating stops the old token.', scimToken, rotateBtn, offBtn),
    row('Default role', 'For provisioned people with no role attribute or mapped group.', scimRole),
    row('Group to role', 'One per line, Group name = admin, creator or viewer.', groupMap),
    h('div', { class: 'so-actions' }, scimSave),
    note,
  )

  const current = (): DomainRow | undefined => state?.domains.find((d) => d.domain === picked)

  const paintList = (): void => {
    const rows = state?.domains ?? []
    const items = rows.length === 0
      ? [h('li', { class: 'so-empty' }, 'No domains yet.')]
      : rows.map((d) => {
        const detail = d.status === 'verified' ? `Verified by ${d.method ?? 'DNS'} on ${dateOf(d.verifiedAt)}${d.sso.configured ? `, SSO ${d.sso.enforce ? 'enforced' : 'on'}` : ''}` : 'Waiting for proof'
        const el = h('li', { class: 'so-item', 'data-sso-domain': d.domain, 'data-picked': String(d.domain === picked) },
          h('button', { type: 'button', class: 'so-pick', 'data-sso-pick': d.domain }, h('strong', {}, d.domain), h('span', {}, detail)),
          h('button', { type: 'button', class: 'btn', 'data-sso-remove': d.domain }, 'Remove'))
        return el
      })
    list.replaceChildren(...items)
  }

  const paintForm = (): void => {
    const d = current()
    const ok = d?.status === 'verified'
    for (const el of [kind, name, issuer, clientId, clientSecret, roleClaim, defaultRole, capture, enforce, saveBtn]) el.disabled = !ok
    dropBtn.disabled = !d?.sso.configured
    dnsBtn.disabled = !d || ok
    mailBtn.disabled = !d || ok
    emailLocal.disabled = !d || ok
    set(challenge, d?.challenge ? `TXT record  ${d.challenge.dnsName}  =  ${d.challenge.dnsValue}` : d ? `${d.domain} is verified.` : 'Add a domain and select it.')
    if (!d) return
    const s = d.sso
    kind.value = s.kind ?? 'okta'
    name.value = s.name ?? ''
    issuer.value = s.issuer ?? ''
    clientId.value = s.clientId ?? ''
    clientSecret.value = ''
    clientSecret.placeholder = s.hasSecret ? 'Stored; leave empty to keep' : 'Not set'
    roleClaim.value = s.roleClaim
    defaultRole.value = s.configured ? s.defaultRole : 'viewer'
    capture.checked = s.configured ? s.capture : true
    enforce.checked = s.enforce
    redirect.value = d.redirectUri ?? 'Saved after the first save'
  }

  const paintScim = (): void => {
    const s = state?.scim
    if (!s) return
    set(scimStatus, s.enabled ? `On: ${s.users} people, ${s.groups} groups${s.lastUsedAt ? `, last used ${new Date(s.lastUsedAt).toLocaleString()}` : ''}` : 'Off')
    scimUrl.value = s.baseUrl
    rotateBtn.textContent = s.enabled ? 'Rotate token' : 'Create token'
    offBtn.disabled = !s.enabled
    copyBtn.disabled = !s.baseUrl
    scimRole.value = s.defaultRole
    groupMap.value = Object.entries(s.groupRoles).map(([g, r]) => `${g} = ${r}`).join('\n')
  }

  const paint = (s: SsoState): void => {
    state = s
    if (!current()) picked = s.domains[0]?.domain ?? ''
    paintList()
    paintForm()
    paintScim()
  }

  const load = (): void => { void call<SsoState>('').then(paint, (err: Error) => set(note, err.message)) }
  const run = (busy: string, work: () => Promise<unknown>, done: string | ((out: any) => string)): void => {
    set(note, busy)
    void work().then((out) => { set(note, typeof done === 'function' ? done(out) : done); load() }, (err: Error) => { set(note, err.message); load() })
  }

  page.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const pick = t.closest<HTMLElement>('[data-sso-pick]')
    const remove = t.closest<HTMLElement>('[data-sso-remove]')
    if (pick) {
      picked = pick.dataset['ssoPick']!
      for (const li of list.querySelectorAll<HTMLElement>('[data-sso-domain]')) li.dataset['picked'] = String(li.dataset['ssoDomain'] === picked)
      paintForm()
    } else if (remove) {
      const d = remove.dataset['ssoRemove']!
      if (!confirm(`Forget ${d} and its single sign-on connection?`)) return
      run('Removing...', () => call(`/domains/${encodeURIComponent(d)}`, 'DELETE'), 'Removed.')
    } else if (t.closest('[data-sso-add]')) {
      run('Claiming...', async () => { const out = await call<{ domain: string }>('/domains', 'POST', { domain: newDomain.value }); picked = out.domain; newDomain.value = '' }, 'Claimed. Publish the TXT record shown below, then check it.')
    } else if (t.closest('[data-sso-verify-dns]') && picked) {
      run('Checking DNS...', () => call<{ verified: boolean; note?: string }>(`/domains/${encodeURIComponent(picked)}/verify`, 'POST', { method: 'dns' }), (o) => (o.verified ? 'Verified.' : o.note ?? 'Not found yet.'))
    } else if (t.closest('[data-sso-verify-email]') && picked) {
      run('Sending...', () => call<{ sentTo: string }>(`/domains/${encodeURIComponent(picked)}/verify`, 'POST', { method: 'email', address: emailLocal.value }), (o) => `Sent to ${o.sentTo}. Open the link in it, then reload this section.`)
    } else if (t.closest('[data-sso-save]') && picked) {
      run('Saving...', () => call(`/domains/${encodeURIComponent(picked)}/sso`, 'PUT', {
        kind: kind.value, name: name.value, issuer: issuer.value, clientId: clientId.value, clientSecret: clientSecret.value,
        roleClaim: roleClaim.value, defaultRole: defaultRole.value, capture: capture.checked, enforce: enforce.checked,
      }), 'Saved.')
    } else if (t.closest('[data-sso-drop]') && picked) {
      run('Removing...', () => call(`/domains/${encodeURIComponent(picked)}/sso`, 'DELETE'), 'Connection removed.')
    } else if (t.closest('[data-scim-rotate]')) {
      if (state?.scim.enabled && !confirm('Rotate the token? The identity provider stops working until you paste the new one.')) return
      run('Making a token...', async () => { scimToken.value = (await call<{ token: string }>('/scim/token', 'POST', {})).token }, 'Copy the token now; it is not shown again.')
    } else if (t.closest('[data-scim-off]')) {
      run('Turning off...', async () => { await call('/scim/token', 'DELETE'); scimToken.value = '' }, 'SCIM is off.')
    } else if (t.closest('[data-scim-copy]')) {
      void navigator.clipboard.writeText(scimUrl.value).then(() => set(note, 'Copied.'), () => set(note, 'Select the address and copy it.'))
    } else if (t.closest('[data-scim-save]')) {
      run('Saving...', () => call('/scim', 'PUT', { defaultRole: scimRole.value, groupRoles: parseGroupRoles(groupMap.value) }), 'Saved.')
    }
  })
  load()
  return page
}

settingsSections.add({
  id: 'sso',
  title: 'SSO and provisioning',
  order: 36,
  icon: () => icon('shield', 18),
  render: settingsPage,
})
