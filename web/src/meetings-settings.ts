/**
 * Settings, Meetings: the owner's own Google and Microsoft OAuth clients (client id, and Google's client secret) with
 * Connect, the auto-record rule and internal domains, the consent notice and its chat message, FormRec Notetaker
 * (join marked meetings by itself, headless or visible, its name), the recap and its email, and the workspace policy
 * switch that lets an admin turn the notetaker off. Built once when Settings is assembled and filled in place from
 * GET /api/meetings, so the page never moves.
 */
import { h } from './dom.js'
import { toggle } from './view-kit.js'
import { token } from './api.js'
import { meetings, setText, type AccountState, type Rule, type View } from './meetings-api.js'
import { setAllowNotetaker } from './meetings-offer.js'

type Provider = 'google' | 'microsoft'

const GUIDE: Record<Provider, { name: string; steps: string; secret: boolean }> = {
  google: {
    name: 'Google Calendar', secret: true,
    steps: 'In the Google Cloud console create an OAuth client of type Desktop app, turn on the Google Calendar API, and paste its client id and client secret. FormREC asks only to read your calendar (calendar.readonly).',
  },
  microsoft: {
    name: 'Microsoft Outlook calendar', secret: false,
    steps: 'In Microsoft Entra register an application with the platform "Mobile and desktop applications" and the redirect http://localhost, allow public client flows, add the delegated permission Calendars.Read, and paste its application (client) id.',
  },
}

function row(label: string, note: string, ...right: (Node | null)[]): HTMLElement {
  return h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, note)), ...right)
}

const input = (attr: string, label: string, type = 'text', placeholder = ''): HTMLInputElement =>
  h('input', { class: 'ig-input', type, autocomplete: 'off', spellcheck: 'false', placeholder, [attr]: '', 'aria-label': label }) as HTMLInputElement

const check = (attr: string, label: string): HTMLElement => toggle(h('input', { [attr]: '', 'aria-label': label }) as HTMLInputElement)

function accountBlock(p: Provider): HTMLElement {
  const g = GUIDE[p]
  const id = input('data-mt-client', `${g.name} client id`, 'text', 'client id')
  const secret = g.secret ? input('data-mt-secret', `${g.name} client secret`, 'password', 'client secret') : null
  const tenant = p === 'microsoft' ? input('data-mt-tenant', 'Microsoft tenant', 'text', 'common') : null
  const result = h('p', { class: 'ig-result', 'data-mt-result': p, 'aria-live': 'polite' }, '')
  const save = h('button', { class: 'btn', type: 'button', 'data-mt-save': p }, 'Save')
  const connect = h('button', { class: 'btn', type: 'button', 'data-mt-connect': p }, 'Connect')
  const forget = h('button', { class: 'btn ig-quiet', type: 'button', 'data-mt-forget': p }, 'Disconnect')
  const say = (text: string, tone: 'ok' | 'bad' | '' = '') => { setText(result, text); result.dataset['tone'] = tone }
  const values = () => ({ clientId: id.value.trim(), ...(secret?.value.trim() ? { clientSecret: secret.value.trim() } : {}), ...(tenant?.value.trim() ? { tenant: tenant.value.trim() } : {}) })
  save.addEventListener('click', () => void meetings.account(p, values()).then(() => { if (secret) secret.value = ''; say('Saved.', 'ok'); return refresh() }).catch((e: Error) => say(e.message, 'bad')))
  forget.addEventListener('click', () => void meetings.forget(p).then(() => { id.value = ''; if (secret) secret.value = ''; say('Disconnected.', 'ok'); return refresh() }).catch((e: Error) => say(e.message, 'bad')))
  connect.addEventListener('click', () => void (async () => {
    say('Opening the sign-in page in your browser...')
    await meetings.account(p, values()).catch(() => undefined)
    const { authUrl } = await meetings.connect(p)
    window.open(authUrl, '_blank', 'noopener')
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      const s = await meetings.status(p)
      if (s.state === 'done') { say('Connected.', 'ok'); await refresh(); return }
      if (s.state === 'failed') { say(s.error ?? 'The sign-in failed.', 'bad'); return }
      if (s.state === 'none') return
    }
  })().catch((e: Error) => say(e.message, 'bad')))
  return h('details', { class: 'ig-service settings-group', 'data-mt-account': p },
    h('summary', { class: 'ig-summary' }, h('span', { class: 'ig-name' }, g.name), h('span', { class: 'ig-chip', 'data-mt-state': p, 'data-on': 'false' }, 'Not connected')),
    h('div', { class: 'ig-body' },
      h('p', { class: 'settings-note' }, g.steps),
      h('div', { class: 'ig-fields' },
        h('label', { class: 'ig-field' }, h('span', {}, 'Client id'), id),
        secret ? h('label', { class: 'ig-field' }, h('span', {}, 'Client secret'), secret) : null,
        tenant ? h('label', { class: 'ig-field' }, h('span', {}, 'Tenant (common, organizations, or an id)'), tenant) : null),
      h('div', { class: 'ig-buttons' }, save, connect, forget),
      result))
}

let root: HTMLElement | null = null

async function policyCall(init?: RequestInit): Promise<{ notetaker: boolean }> {
  const res = await fetch('/api/workspace/policy', { ...init, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' } })
  return (await res.json()) as { notetaker: boolean }
}

export function meetingsSettings(): HTMLElement {
  const rule = h('select', { class: 'ig-input', 'data-mt-set-rule': '', 'aria-label': 'Auto-record rule' },
    ...([['manual', 'Only the meetings I choose'], ['all', 'All meetings'], ['internal', 'Internal meetings only'], ['internal-no-1on1', 'Internal meetings without one-to-ones']] as [Rule, string][]).map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
  const domains = input('data-mt-set-domains', 'Internal email domains', 'text', 'example.com, example.org')
  const message = h('textarea', { class: 'ig-input mt-message', rows: '4', 'data-mt-set-message': '', 'aria-label': 'Consent message', maxlength: '1000' }) as HTMLTextAreaElement
  const name = input('data-mt-set-name', 'Notetaker name', 'text', 'FormREC Notetaker (recording)')
  const saveText = h('button', { class: 'btn', type: 'button', 'data-mt-save-text': '' }, 'Save')
  const saved = h('p', { class: 'ig-result', 'data-mt-saved': '', 'aria-live': 'polite' }, '')

  const on = (attr: string, change: (checked: boolean) => Promise<unknown>) => {
    const box = root?.querySelector<HTMLInputElement>(`[${attr}]`)
    box?.addEventListener('change', () => void change(box.checked).then(() => refresh()).catch(() => refresh()))
  }

  const view = h('div', { class: 'ig-settings mt-settings', 'data-meetings-settings': '' },
    h('h3', { class: 'ig-subhead' }, 'Calendars'),
    h('p', { class: 'settings-note' }, 'Your own OAuth client talks to Google or Microsoft straight from this computer; nothing passes through FormREC servers. An iCalendar link is added in Integrations.'),
    accountBlock('google'), accountBlock('microsoft'),
    h('h3', { class: 'ig-subhead' }, 'Auto-record'),
    row('Which meetings are marked to record', 'Like Loom AI for Meetings. A switch on a single meeting always wins.', rule),
    row('Your email domains', 'Internal means every attendee is on one of these (your connected accounts add theirs).', domains),
    h('h3', { class: 'ig-subhead' }, 'Consent'),
    row('Show a notice before recording', 'Before FormREC records a call on this computer, ask you to tell the others. The Recording indicator is always on while it records.', check('data-mt-set-notice', 'Show a notice')),
    row('Message for the meeting chat', 'Ready to paste; the notetaker posts it by itself. {owner} becomes your name.', message),
    row('Notetaker posts it in the chat', 'When the meeting page has a chat the notetaker can reach.', check('data-mt-set-post', 'Post in chat')),
    h('h3', { class: 'ig-subhead' }, 'FormREC Notetaker'),
    row('Allow the notetaker in this workspace', 'Workspace policy: an admin can turn the notetaker off for everyone using this library.', check('data-mt-policy', 'Allow notetaker')),
    row('Join marked meetings by itself', 'About a minute before a marked meeting starts, if it has a link. Off: only when you send it.', check('data-mt-set-auto', 'Auto join')),
    row('Run it without a window', 'Off: a browser window opens on this computer while it is in the meeting.', check('data-mt-set-headless', 'Headless')),
    row('Name it joins with', 'It says plainly that it is recording.', name),
    h('h3', { class: 'ig-subhead' }, 'After a meeting'),
    row('Make the AI recap', 'Summary, highlights and action items as a document next to the recording.', check('data-mt-set-recap', 'Make recap')),
    row('Email the recap to attendees', 'Needs mail set up. Off: use Email recap on a recording yourself.', check('data-mt-set-email', 'Email recap')),
    h('div', { class: 'ig-buttons' }, saveText, saved))
  root = view

  rule.addEventListener('change', () => void meetings.settings({ rule: rule.value as Rule }).then(() => setText(saved, 'Saved.')))
  saveText.addEventListener('click', () => void meetings.settings({
    internalDomains: domains.value.split(/[,\s]+/).map((d) => d.trim().toLowerCase()).filter(Boolean),
    consent: { message: message.value.trim() || undefined },
    notetaker: { name: name.value.trim() || undefined },
  }).then(() => { setText(saved, 'Saved.'); saved.dataset['tone'] = 'ok' }).catch((e: Error) => { setText(saved, e.message); saved.dataset['tone'] = 'bad' }))
  queueMicrotask(() => {
    on('data-mt-set-notice', (c) => meetings.settings({ consent: { notice: c } }))
    on('data-mt-set-post', (c) => meetings.settings({ consent: { postInChat: c } }))
    on('data-mt-set-auto', (c) => meetings.settings({ notetaker: { auto: c } }))
    on('data-mt-set-headless', (c) => meetings.settings({ notetaker: { headless: c } }))
    on('data-mt-set-recap', (c) => meetings.settings({ recap: { make: c } }))
    on('data-mt-set-email', (c) => meetings.settings({ recap: { email: c } }))
    on('data-mt-policy', async (c) => { await policyCall({ method: 'PATCH', body: JSON.stringify({ notetaker: c }) }); setAllowNotetaker(c) })
    // A refused read (a page opened by a player link has no run token) leaves the section as drawn.
    void refresh().catch(() => undefined)
  })
  return view
}

function fillAccount(p: Provider, a: AccountState): void {
  if (!root) return
  const chip = root.querySelector<HTMLElement>(`[data-mt-state="${p}"]`)
  setText(chip, a.connected ? (a.email ? `Connected as ${a.email}` : 'Connected') : a.configured ? 'Client saved, not connected' : 'Not connected')
  if (chip) chip.dataset['on'] = String(a.connected)
  const block = root.querySelector(`[data-mt-account="${p}"]`)
  const id = block?.querySelector<HTMLInputElement>('[data-mt-client]')
  if (id && document.activeElement !== id && id.value !== a.clientId) id.value = a.clientId
  const secret = block?.querySelector<HTMLInputElement>('[data-mt-secret]')
  if (secret && secret.placeholder !== (a.hasSecret ? 'secret saved' : 'client secret')) secret.placeholder = a.hasSecret ? 'secret saved' : 'client secret'
  const tenant = block?.querySelector<HTMLInputElement>('[data-mt-tenant]')
  if (tenant && document.activeElement !== tenant && tenant.value !== a.tenant) tenant.value = a.tenant
}

export function fillSettings(v: View, policyOn: boolean): void {
  if (!root) return
  const set = (attr: string, value: boolean) => { const b = root!.querySelector<HTMLInputElement>(`[${attr}]`); if (b && b.checked !== value) b.checked = value }
  const rule = root.querySelector<HTMLSelectElement>('[data-mt-set-rule]')
  if (rule && rule.value !== v.settings.rule) rule.value = v.settings.rule
  const domains = root.querySelector<HTMLInputElement>('[data-mt-set-domains]')
  if (domains && document.activeElement !== domains) domains.value = v.settings.internalDomains.join(', ')
  const message = root.querySelector<HTMLTextAreaElement>('[data-mt-set-message]')
  if (message && document.activeElement !== message) message.value = v.settings.consent.message
  const name = root.querySelector<HTMLInputElement>('[data-mt-set-name]')
  if (name && document.activeElement !== name) name.value = v.settings.notetaker.name
  set('data-mt-set-notice', v.settings.consent.notice)
  set('data-mt-set-post', v.settings.consent.postInChat)
  set('data-mt-set-auto', v.settings.notetaker.auto)
  set('data-mt-set-headless', v.settings.notetaker.headless)
  set('data-mt-set-recap', v.settings.recap.make)
  set('data-mt-set-email', v.settings.recap.email)
  set('data-mt-policy', policyOn)
  fillAccount('google', v.accounts.google)
  fillAccount('microsoft', v.accounts.microsoft)
}

async function refresh(): Promise<void> {
  const [v, p] = await Promise.all([meetings.view(), policyCall().catch(() => ({ notetaker: true }))])
  fillSettings(v, p.notetaker !== false)
}
