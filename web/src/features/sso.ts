/**
 * The "SSO and provisioning" Settings section (R4-42, R4-35, R4-24): for a team that runs a relay (docs/relay.md).
 *  - Domains: claim a domain, prove it with a DNS TXT record or an email to admin@ (and the like), see the method and date.
 *  - Single sign-on per verified domain, one connection of either kind: OpenID Connect (Okta, Microsoft Entra, Google
 *    Workspace or any issuer with discovery; the ID token claim that names the role) or SAML 2.0 (the relay's entity id,
 *    Assertion Consumer Service and metadata address to copy, the identity provider's metadata from an https address or
 *    pasted XML, the attributes for email and role, the single logout address to give the provider, and the switch for
 *    sign-in started at the provider, off by default); the default role, Domain Capture and Enforce SSO are the same for both.
 *    Both blocks are always on screen, the one not chosen disabled, so choosing a kind moves nothing.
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
  sso: { configured: boolean; protocol?: 'oidc' | 'saml'; kind?: string; name?: string; issuer?: string; ssoUrl?: string; sloUrl?: string; idpInitiated?: boolean; certificates?: number; clientId?: string; hasSecret: boolean; roleClaim: string; defaultRole: string; capture: boolean; enforce: boolean; lastSignInAt?: string }
  /** What the identity provider is given for a SAML connection (known for every verified domain). */
  saml?: { entityId: string; acsUrl: string; metadataUrl: string; loginUrl: string; logoutUrl: string; emailAttribute?: string; certificates?: { subject: string; notAfter: string; fingerprint: string }[] }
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

  const protocol = select('data-sso-protocol', 'Connection type', [['oidc', 'OpenID Connect'], ['saml', 'SAML 2.0']])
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
  const samlEntity = input('data-saml-entity', 'Entity ID', { readonly: '' })
  const samlAcs = input('data-saml-acs', 'Assertion Consumer Service URL', { readonly: '' })
  const samlMeta = input('data-saml-metadata', 'Metadata address of this relay', { readonly: '' })
  const samlLogout = input('data-saml-logout', 'Single logout URL', { readonly: '' })
  const samlIdpInit = check('data-saml-idp-initiated', 'Sign-in started at the identity provider')
  const samlIdp = input('data-saml-idp', 'Identity provider', { readonly: '' })
  const samlMetaUrl = input('data-saml-metadata-url', 'Identity provider metadata address', { placeholder: 'https://acme.okta.com/app/.../sso/saml/metadata', maxlength: '1000' })
  const samlMetaXml = h('textarea', { class: 'so-input so-area', 'data-saml-metadata-xml': '', 'aria-label': 'Identity provider metadata XML', rows: '3', spellcheck: 'false', maxlength: '48000', placeholder: 'Or paste the metadata XML' }) as HTMLTextAreaElement
  const samlEmailAttr = input('data-saml-email-attribute', 'Email attribute', { placeholder: 'Empty: the NameID', maxlength: '80' })
  const samlRoleAttr = input('data-saml-role-attribute', 'Role attribute', { placeholder: 'formrecRole', maxlength: '80' })
  const samlCopy = (which: string, label: string): HTMLButtonElement => h('button', { type: 'button', class: 'btn', 'data-saml-copy': which }, label) as HTMLButtonElement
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
    h('p', { class: 'settings-note' }, 'For teams that run a relay. Single sign-on is SAML 2.0 or OpenID Connect, one per verified domain; Okta, Microsoft Entra and Google Workspace offer both. SCIM 2.0 provisions and deprovisions people from your identity provider; deactivating someone ends their sessions on the relay at once, and the change reaches this computer on the next sync.'),
    h('h4', { class: 'so-subhead' }, 'Domains'),
    row('Claim a domain', 'Prove you own it with a DNS TXT record, or an email to a role address at the domain.', newDomain, addBtn),
    list,
    challenge,
    row('Verify', 'The selected domain. DNS is checked by the relay now; email sends a one-time link.', dnsBtn, emailLocal, mailBtn),
    h('h4', { class: 'so-subhead' }, 'Single sign-on for the selected domain'),
    row('Connection type', 'A domain has one: SAML 2.0 or OpenID Connect. Saving one replaces the other.', protocol),
    row('Button label', 'Shown to people signing in.', name),
    h('h5', { class: 'so-subhead so-sub' }, 'OpenID Connect'),
    row('Provider', 'Okta, Microsoft Entra, Google Workspace or any issuer with discovery.', kind),
    row('Issuer', 'https address; the relay reads its discovery document.', issuer),
    row('Client ID', 'From the application you created at the provider.', clientId),
    row('Client secret', 'Write-only: leave empty to keep the stored one.', clientSecret),
    row('Redirect URI', 'Give this to the provider.', redirect),
    row('Role claim', 'The ID token claim naming the role: default, creator, viewer or admin.', roleClaim),
    h('h5', { class: 'so-subhead so-sub' }, 'SAML 2.0'),
    row('Entity ID', 'Give this to the provider as the SP entity id and audience.', samlEntity, samlCopy('entity', 'Copy')),
    row('Assertion Consumer Service', 'Give this to the provider as the ACS URL (HTTP-POST). The assertion must be signed.', samlAcs, samlCopy('acs', 'Copy')),
    row('Single logout', 'Give this to the provider as the logout URL (HTTP-Redirect and HTTP-POST). Signing out here then signs out there, and the provider can end sessions here; its messages must be signed.', samlLogout, samlCopy('logout', 'Copy')),
    row('Metadata of this relay', 'Some providers read the settings above from here, with the certificate that signs our logout messages.', samlMeta, samlCopy('metadata', 'Copy')),
    row('Provider metadata address', 'https address of the provider\'s metadata; read when you save.', samlMetaUrl),
    row('Provider metadata XML', 'Or paste it. Entity id, sign-in address and signing certificates come from it.', samlMetaXml),
    row('Saved provider', 'What the relay trusts now.', samlIdp),
    row('Email attribute', 'Empty: the NameID, which must be an email address.', samlEmailAttr),
    row('Role attribute', 'The attribute naming the role: default, creator, viewer or admin.', samlRoleAttr),
    row('Sign-in from the provider', 'Accept sign-in started at the provider (an app tile). Off by default: such a response cannot be tied to the browser that began it, so the check against forged sign-ins does not apply.', samlIdpInit),
    h('h5', { class: 'so-subhead so-sub' }, 'Both'),
    row('Default role', 'For people whose sign-in carries no role.', defaultRole),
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
    paintProtocol(ok)
    dropBtn.disabled = !d?.sso.configured
    dnsBtn.disabled = !d || ok
    mailBtn.disabled = !d || ok
    emailLocal.disabled = !d || ok
    set(challenge, d?.challenge ? `TXT record  ${d.challenge.dnsName}  =  ${d.challenge.dnsValue}` : d ? `${d.domain} is verified.` : 'Add a domain and select it.')
    if (!d) return
    const s = d.sso
    const isSaml = s.configured && s.protocol === 'saml'
    if (s.configured) protocol.value = isSaml ? 'saml' : 'oidc'
    kind.value = isSaml ? 'okta' : (s.kind ?? 'okta')
    name.value = s.name ?? ''
    issuer.value = isSaml ? '' : (s.issuer ?? '')
    clientId.value = s.clientId ?? ''
    clientSecret.value = ''
    clientSecret.placeholder = s.hasSecret ? 'Stored; leave empty to keep' : 'Not set'
    roleClaim.value = isSaml ? '' : s.roleClaim
    defaultRole.value = s.configured ? s.defaultRole : 'viewer'
    capture.checked = s.configured ? s.capture : true
    enforce.checked = s.enforce
    redirect.value = d.redirectUri ?? 'Saved after the first save'
    samlEntity.value = d.saml?.entityId ?? 'Verify the domain first'
    samlAcs.value = d.saml?.acsUrl ?? 'Verify the domain first'
    samlMeta.value = d.saml?.metadataUrl ?? 'Verify the domain first'
    samlLogout.value = d.saml?.logoutUrl ?? 'Verify the domain first'
    samlIdpInit.checked = isSaml && s.idpInitiated === true
    samlMetaUrl.value = ''
    samlMetaXml.value = ''
    samlEmailAttr.value = d.saml?.emailAttribute ?? ''
    samlRoleAttr.value = isSaml ? s.roleClaim : ''
    const first = d.saml?.certificates?.[0]
    samlIdp.value = isSaml ? `${s.issuer ?? ''}, ${s.certificates ?? 0} certificate${s.certificates === 1 ? '' : 's'}${first ? `, first ends ${dateOf(first.notAfter)}` : ''}${s.sloUrl ? ', single logout' : ''}` : 'Not set'
    samlIdp.title = isSaml ? `${s.ssoUrl ?? ''}` : ''
    paintProtocol(ok)
  }

  /** Both blocks stay on screen; the one not chosen is disabled, so choosing a kind moves nothing. */
  const paintProtocol = (verified: boolean): void => {
    const saml = protocol.value === 'saml'
    for (const el of [protocol, name, defaultRole, capture, enforce, saveBtn]) el.disabled = !verified
    for (const el of [kind, issuer, clientId, clientSecret, roleClaim]) el.disabled = !verified || saml
    for (const el of [samlMetaUrl, samlMetaXml, samlEmailAttr, samlRoleAttr, samlIdpInit]) el.disabled = !verified || !saml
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
    } else if (t.closest('[data-sso-save]') && picked && protocol.value === 'saml') {
      const metadataUrl = samlMetaUrl.value.trim()
      const metadataXml = samlMetaXml.value.trim()
      run('Saving...', () => call(`/domains/${encodeURIComponent(picked)}/saml`, 'PUT', {
        name: name.value, ...(metadataUrl ? { metadataUrl } : metadataXml ? { metadataXml } : {}),
        emailAttribute: samlEmailAttr.value.trim(), roleAttribute: samlRoleAttr.value.trim(), defaultRole: defaultRole.value, capture: capture.checked, enforce: enforce.checked, idpInitiated: samlIdpInit.checked,
      }), 'Saved. Give the entity id and the Assertion Consumer Service address to your identity provider, then sign in once with SSO before turning Enforce SSO on.')
    } else if (t.closest('[data-sso-save]') && picked) {
      run('Saving...', () => call(`/domains/${encodeURIComponent(picked)}/sso`, 'PUT', {
        kind: kind.value, name: name.value, issuer: issuer.value, clientId: clientId.value, clientSecret: clientSecret.value,
        roleClaim: roleClaim.value, defaultRole: defaultRole.value, capture: capture.checked, enforce: enforce.checked,
      }), 'Saved.')
    } else if (t.closest('[data-saml-copy]')) {
      const which = t.closest<HTMLElement>('[data-saml-copy]')!.dataset['samlCopy']
      const field = which === 'entity' ? samlEntity : which === 'acs' ? samlAcs : which === 'logout' ? samlLogout : samlMeta
      void navigator.clipboard.writeText(field.value).then(() => set(note, 'Copied.'), () => set(note, 'Select the address and copy it.'))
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
  protocol.addEventListener('change', () => paintProtocol(current()?.status === 'verified'))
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
