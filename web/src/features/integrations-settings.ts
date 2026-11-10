/**
 * Settings, Integrations: every service with its status, its fields and a Test button; outgoing webhooks; the
 * recorder SDK and its pairings; link previews and the public link base. Everything is built once, when Settings is
 * assembled (before the first paint), and filled in place from GET /api/integrations; lists that grow (webhooks,
 * pairings) live in boxes of reserved height so the page around them never moves.
 */
import { h } from '../dom.js'
import { toggle } from '../view-kit.js'
import { integrations, setText, type FieldValue, type State } from './integrations-api.js'

interface Field { key: string; label: string; secret?: boolean; placeholder?: string; type?: string }
interface ServiceDef { id: string; name: string; what: string; fields: Field[] }

/** The services, in the order Settings shows them (the server's connections.ts holds their schemas). */
export const SERVICES: readonly ServiceDef[] = [
  { id: 'slack', name: 'Slack', what: 'Post a recording (title, poster, summary, link) to a channel through an incoming webhook.', fields: [
    { key: 'webhookUrl', label: 'Incoming webhook link', secret: true, placeholder: 'https://hooks.slack.com/services/...' },
    { key: 'channel', label: 'Channel (optional)', placeholder: '#product' }] },
  { id: 'teams', name: 'Microsoft Teams', what: 'Post a card with the poster and link through a Teams incoming webhook or Workflow.', fields: [
    { key: 'webhookUrl', label: 'Incoming webhook link', secret: true, placeholder: 'https://example.webhook.office.com/...' }] },
  { id: 'jira', name: 'Jira Cloud', what: 'Create a work item with the bug report text, link and chapters.', fields: [
    { key: 'site', label: 'Site', placeholder: 'https://your-team.atlassian.net' },
    { key: 'email', label: 'Account email', placeholder: 'you@example.com' },
    { key: 'token', label: 'API token', secret: true },
    { key: 'project', label: 'Project key', placeholder: 'APP' },
    { key: 'issueType', label: 'Work type', placeholder: 'Bug' }] },
  { id: 'linear', name: 'Linear', what: 'Create an issue in a team. Without a key, a prefilled new issue page.', fields: [
    { key: 'token', label: 'Personal API key', secret: true },
    { key: 'teamId', label: 'Team id', placeholder: 'the team UUID' },
    { key: 'teamKey', label: 'Team key (for prefilled links)', placeholder: 'ENG' }] },
  { id: 'github', name: 'GitHub', what: 'Create an issue. Without a token, a prefilled new issue page.', fields: [
    { key: 'repo', label: 'Repository', placeholder: 'owner/name' },
    { key: 'token', label: 'Token (optional)', secret: true }] },
  { id: 'gitlab', name: 'GitLab', what: 'A prefilled new issue page (simplified: links only, no token).', fields: [
    { key: 'project', label: 'Project path', placeholder: 'group/project' },
    { key: 'site', label: 'Site', placeholder: 'https://gitlab.com' }] },
  { id: 'notion', name: 'Notion', what: 'Publish the recording as a page under a page shared with your integration.', fields: [
    { key: 'token', label: 'Integration token', secret: true },
    { key: 'parentPageId', label: 'Parent page id', placeholder: '32 hex characters from the page link' }] },
  { id: 'confluence', name: 'Confluence Cloud', what: 'Publish the recording as a page in a space.', fields: [
    { key: 'site', label: 'Site', placeholder: 'https://your-team.atlassian.net' },
    { key: 'email', label: 'Account email' },
    { key: 'token', label: 'API token', secret: true },
    { key: 'spaceKey', label: 'Space key', placeholder: 'TEAM' },
    { key: 'parentId', label: 'Parent page id (optional)' }] },
  { id: 'calendar', name: 'Calendar', what: 'Meetings from an iCalendar link (Google or Outlook "secret address", webcal) or an .ics file, listed in Meetings with a reminder.', fields: [
    { key: 'url', label: 'Calendar link', secret: true, placeholder: 'https://calendar.google.com/calendar/ical/.../basic.ics' },
    { key: 'file', label: 'or an .ics file on this computer', placeholder: '/Users/you/calendar.ics' },
    { key: 'remindMinutes', label: 'Remind me this many minutes before', placeholder: '2', type: 'number' }] },
]

/** notification, digest and code carry { to, subject, text } for a mail step (src/features/integrations/notices.ts). */
const EVENTS = ['saved', 'shared', 'viewed', 'commented', 'notification', 'digest', 'code'] as const

function row(label: string, note: string, ...right: (Node | null)[]): HTMLElement {
  return h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, note)), ...right)
}

function serviceBlock(def: ServiceDef): HTMLElement {
  const inputs = def.fields.map((f) => h('input', {
    class: 'ig-input', type: f.type ?? (f.secret ? 'password' : 'text'), autocomplete: 'off', spellcheck: 'false',
    placeholder: f.placeholder ?? '', 'data-ig-field': f.key, 'aria-label': `${def.name} ${f.label}`,
  }) as HTMLInputElement)
  const result = h('p', { class: 'ig-result', 'data-ig-result': def.id, 'aria-live': 'polite' }, '')
  const save = h('button', { class: 'btn', type: 'button', 'data-ig-save': def.id }, 'Save')
  const test = h('button', { class: 'btn', type: 'button', 'data-ig-test': def.id }, 'Test')
  const remove = h('button', { class: 'btn ig-quiet', type: 'button', 'data-ig-remove': def.id }, 'Disconnect')
  const block = h('details', { class: 'ig-service settings-group', 'data-ig-service': def.id },
    h('summary', { class: 'ig-summary' },
      h('span', { class: 'ig-name' }, def.name),
      h('span', { class: 'ig-chip', 'data-ig-state': def.id, 'data-on': 'false' }, 'Not connected')),
    h('div', { class: 'ig-body' },
      h('p', { class: 'settings-note' }, def.what),
      h('div', { class: 'ig-fields' }, ...def.fields.map((f, i) => h('label', { class: 'ig-field' }, h('span', {}, f.label), inputs[i]!))),
      h('div', { class: 'ig-buttons' }, save, test, remove),
      result))
  const value = () => Object.fromEntries(def.fields.map((f, i) => [f.key, f.type === 'number' && inputs[i]!.value ? Number(inputs[i]!.value) : inputs[i]!.value.trim()]))
  save.addEventListener('click', () => void act(result, async () => {
    await integrations.save(def.id, value())
    def.fields.forEach((f, i) => { if (f.secret) inputs[i]!.value = '' })
    return 'Saved.'
  }))
  test.addEventListener('click', () => void act(result, async () => { const r = await integrations.test(def.id); return `${r.ok ? 'Works' : 'Failed'}: ${r.detail}` }))
  remove.addEventListener('click', () => void act(result, async () => { await integrations.remove(def.id); for (const i of inputs) i.value = ''; return 'Disconnected.' }))
  return block
}

/** Run an action, show its outcome in the block's result line, then refresh every status in place. */
async function act(result: HTMLElement, work: () => Promise<string>): Promise<void> {
  setText(result, 'Working...')
  try {
    setText(result, await work())
    result.dataset['tone'] = 'ok'
  } catch (error) {
    setText(result, (error as Error).message)
    result.dataset['tone'] = 'bad'
  }
  await refresh()
}

let root: HTMLElement | null = null

function setPlaceholder(input: HTMLInputElement, text: string): void {
  if (input.placeholder !== text) input.placeholder = text
}

/** A list is rebuilt only when what it shows changed, so a refresh of the same state touches nothing. */
function changed(el: HTMLElement, signature: string): boolean {
  if (el.dataset['sig'] === signature) return false
  el.dataset['sig'] = signature
  return true
}

export function fill(state: State): void {
  if (!root) return
  for (const svc of state.services) {
    const chip = root.querySelector<HTMLElement>(`[data-ig-state="${svc.id}"]`)
    const failed = svc.lastTest && !svc.lastTest.ok
    setText(chip, svc.connected ? (failed ? 'Test failed' : svc.lastTest ? 'Connected, tested' : 'Connected') : 'Not connected')
    if (chip) { chip.dataset['on'] = String(svc.connected && !failed); chip.dataset['failed'] = String(Boolean(failed)) }
    const block = root.querySelector(`[data-ig-service="${svc.id}"]`)
    for (const input of block?.querySelectorAll<HTMLInputElement>('[data-ig-field]') ?? []) {
      const v = svc.fields[input.dataset['igField'] ?? '']
      if (v && typeof v === 'object' && 'set' in v) setPlaceholder(input, `saved ${(v as FieldValue).hint}`)
      else if (v !== undefined && document.activeElement !== input) input.value = Array.isArray(v) ? v.join(', ') : String(v)
    }
  }
  const previews = root.querySelector<HTMLInputElement>('[data-ig-previews]')
  if (previews) previews.checked = state.previews
  const base = root.querySelector<HTMLInputElement>('[data-ig-public-base]')
  if (base && document.activeElement !== base) base.value = state.publicBase ?? ''
  const hooks = root.querySelector<HTMLElement>('[data-ig-webhooks]')
  if (hooks && changed(hooks, JSON.stringify(state.webhooks))) hooks.replaceChildren(...(state.webhooks.length === 0 ? [h('li', { class: 'ig-empty' }, 'No webhooks yet.')] : state.webhooks.map((w) => h('li', { class: 'ig-item', 'data-ig-webhook': w.id },
    h('span', { class: 'ig-item-main' }, h('strong', {}, w.label), h('span', {}, `${w.url}  ${w.events.join(', ')}`)),
    h('span', { class: 'ig-item-state', 'data-ig-webhook-state': w.id }, w.lastTest ? (w.lastTest.ok ? 'Test delivered' : 'Test failed') : ''),
    h('button', { class: 'btn', type: 'button', 'data-ig-webhook-test': w.id }, 'Test'),
    h('button', { class: 'btn ig-quiet', type: 'button', 'data-ig-webhook-remove': w.id }, 'Remove')))))
  const sdkOn = root.querySelector<HTMLInputElement>('[data-ig-sdk]')
  if (sdkOn) sdkOn.checked = state.sdk.enabled
  const port = root.querySelector<HTMLInputElement>('[data-ig-sdk-port]')
  if (port && document.activeElement !== port) port.value = String(state.sdk.port)
  setText(root.querySelector('[data-ig-sdk-state]'), state.sdk.error ? `Not listening: ${state.sdk.error}` : state.sdk.running ? `Listening on http://127.0.0.1:${state.sdk.running}` : 'Off')
  const pairingList = root.querySelector<HTMLElement>('[data-ig-pairings]')
  if (pairingList && changed(pairingList, JSON.stringify([state.sdk.waiting, state.sdk.paired]))) pairingList.replaceChildren(...(state.sdk.waiting.length === 0 && state.sdk.paired.length === 0 ? [h('li', { class: 'ig-empty' }, 'No pages are paired or waiting.')] : [
    ...state.sdk.waiting.map((p) => h('li', { class: 'ig-item', 'data-ig-pairing': p.id },
      h('span', { class: 'ig-item-main' }, h('strong', {}, `${p.code}  ${p.name}`), h('span', {}, `${p.origin} asks to record into FormRec. Approve only if the page shows this code.`)),
      h('button', { class: 'btn', type: 'button', 'data-ig-approve': p.id }, 'Approve'),
      h('button', { class: 'btn ig-quiet', type: 'button', 'data-ig-deny': p.id }, 'Deny'))),
    ...state.sdk.paired.map((p) => h('li', { class: 'ig-item', 'data-ig-paired': p.origin },
      h('span', { class: 'ig-item-main' }, h('strong', {}, p.name), h('span', {}, `${p.origin}, paired ${p.created.slice(0, 10)}`)),
      h('button', { class: 'btn ig-quiet', type: 'button', 'data-ig-unpair': p.origin }, 'Forget'))),
  ]))
}

export async function refresh(): Promise<void> {
  try {
    fill(await integrations.state())
  } catch {
    // the server is not reachable; statuses keep their last text
  }
}

export function integrationsSettings(): HTMLElement {
  const previews = h('input', { type: 'checkbox', 'data-ig-previews': '', 'aria-label': 'Show poster and summary in messages' }) as HTMLInputElement
  const base = h('input', { class: 'ig-input', type: 'url', placeholder: 'https://videos.example.com', 'data-ig-public-base': '', 'aria-label': 'Public link base' }) as HTMLInputElement
  const optionsResult = h('p', { class: 'ig-result', 'data-ig-result': 'options' }, '')
  previews.addEventListener('change', () => void act(optionsResult, async () => { await integrations.options({ previews: previews.checked }); return previews.checked ? 'Messages show the poster and summary.' : 'Messages show the title and link only.' }))
  base.addEventListener('change', () => void act(optionsResult, async () => { await integrations.options({ publicBase: base.value.trim() }); return base.value.trim() ? 'Links point at your share pages.' : 'Links point at the share feature or this computer.' }))

  const label = h('input', { class: 'ig-input', type: 'text', placeholder: 'Zapier catch hook', 'data-ig-webhook-label': '', 'aria-label': 'Webhook name' }) as HTMLInputElement
  const url = h('input', { class: 'ig-input', type: 'url', placeholder: 'https://hooks.zapier.com/hooks/catch/...', 'data-ig-webhook-url': '', 'aria-label': 'Webhook link' }) as HTMLInputElement
  const events = EVENTS.map((e) => h('label', { class: 'ig-check' }, h('input', { type: 'checkbox', value: e, checked: e === 'saved', 'data-ig-webhook-event': e }), h('span', {}, e)))
  const hookResult = h('p', { class: 'ig-result ig-secret', 'data-ig-result': 'webhooks' }, '')
  const add = h('button', { class: 'btn', type: 'button', 'data-ig-webhook-add': '' }, 'Add webhook')
  add.addEventListener('click', () => void act(hookResult, async () => {
    const chosen = events.map((l) => l.querySelector('input') as HTMLInputElement).filter((i) => i.checked).map((i) => i.value)
    const made = await integrations.addWebhook({ label: label.value.trim() || 'Webhook', url: url.value.trim(), events: chosen })
    label.value = ''; url.value = ''
    return `Added. Signing secret (shown once): ${made.secret}`
  }))
  const hooks = h('ul', { class: 'ig-list', 'data-ig-webhooks': '' }, h('li', { class: 'ig-empty' }, 'No webhooks yet.'))
  hooks.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const testId = t.closest<HTMLElement>('[data-ig-webhook-test]')?.dataset['igWebhookTest']
    const removeId = t.closest<HTMLElement>('[data-ig-webhook-remove]')?.dataset['igWebhookRemove']
    if (testId) void act(hookResult, async () => { const r = await integrations.testWebhook(testId); return `${r.ok ? 'Delivered' : 'Failed'}: ${r.detail}` })
    if (removeId) void act(hookResult, async () => { await integrations.removeWebhook(removeId); return 'Removed.' })
  })

  const sdkOn = h('input', { type: 'checkbox', 'data-ig-sdk': '', 'aria-label': 'Recorder SDK listener' }) as HTMLInputElement
  const port = h('input', { class: 'ig-input ig-port', type: 'number', min: '1024', max: '65535', 'data-ig-sdk-port': '', 'aria-label': 'Recorder SDK port' }) as HTMLInputElement
  const sdkResult = h('p', { class: 'ig-result', 'data-ig-result': 'sdk' }, '')
  const applySdk = () => void act(sdkResult, async () => { const s = await integrations.sdk({ enabled: sdkOn.checked, port: Number(port.value) || undefined }); return s.error ? `Could not listen: ${s.error}` : s.running ? 'Pages on this computer can pair.' : 'Off.' })
  sdkOn.addEventListener('change', applySdk)
  port.addEventListener('change', applySdk)
  const pairings = h('ul', { class: 'ig-list', 'data-ig-pairings': '' }, h('li', { class: 'ig-empty' }, 'No pages are paired or waiting.'))
  pairings.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const ok = t.closest<HTMLElement>('[data-ig-approve]')?.dataset['igApprove']
    const no = t.closest<HTMLElement>('[data-ig-deny]')?.dataset['igDeny']
    const forget = t.closest<HTMLElement>('[data-ig-unpair]')?.dataset['igUnpair']
    if (ok) void act(sdkResult, async () => { await integrations.decide(ok, true); return 'Approved. The page can record now.' })
    if (no) void act(sdkResult, async () => { await integrations.decide(no, false); return 'Denied.' })
    if (forget) void act(sdkResult, async () => { await integrations.unpair(forget); return 'Forgotten.' })
  })

  root = h('div', { class: 'ig-settings', 'data-integrations-settings': '' },
    h('p', { class: 'settings-note' }, 'Tokens and webhook links are kept in your data folder (integrations/connections.json, readable only by you) and are never shown again in full. FormRec opens your mail app to send email; it does not send mail itself (no SMTP).'),
    h('div', { class: 'settings-group' },
      row('Show poster and summary', 'Off: messages and unfurls show the title and link only (private previews).', h('span', { class: 'rv ig-switch' }, toggle(previews))),
      row('Public link base', 'Where you host share pages; links become <base>/<recording>/ when no share link exists.', base)),
    optionsResult,
    ...SERVICES.map(serviceBlock),
    h('h4', { class: 'ig-subhead' }, 'Webhooks'),
    h('p', { class: 'settings-note' }, 'For Zapier, Make, n8n or your own server: signed JSON on each event (X-FormRec-Signature, HMAC-SHA256), retried on failure. Salesforce, HubSpot, Zendesk and Intercom are reached this way or with Copy as rich link.'),
    h('div', { class: 'settings-group ig-pad' },
      h('div', { class: 'ig-fields' }, h('label', { class: 'ig-field' }, h('span', {}, 'Name'), label), h('label', { class: 'ig-field' }, h('span', {}, 'Link'), url)),
      h('div', { class: 'ig-buttons' }, ...events, add)),
    hookResult,
    hooks,
    h('h4', { class: 'ig-subhead' }, 'Recorder SDK'),
    h('p', { class: 'settings-note' }, 'A web page on this computer can include formrec-sdk.js to record itself into your library, after you approve its pairing code here.'),
    h('div', { class: 'settings-group' },
      row('Listen for pages', 'On 127.0.0.1 only, for pages you pair.', h('span', { class: 'rv ig-switch' }, toggle(sdkOn))),
      row('Port', 'Pages use http://127.0.0.1:<port>/formrec-sdk.js', port),
      row('Status', '', h('span', { class: 'settings-value', 'data-ig-sdk-state': '' }, 'Off'))),
    sdkResult,
    pairings,
  )
  // While Settings is open, waiting pairings show up without a reload (text and list in their reserved box).
  setInterval(() => {
    if (root?.closest('dialog')?.hasAttribute('open')) void refresh()
  }, 3000)
  void refresh()
  return root
}
