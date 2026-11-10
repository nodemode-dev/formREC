/**
 * Settings, Integrations, Apps: the twelve integration apps (APP_ROWS order), each a closed block with its status chip.
 * The rows exist before the first paint; the server's details (GET /api/integrations/apps) fill them in place: the
 * description, install folder and INSTALL.md link, the fields (a secret is write-only: its placeholder says set or
 * not set and the box stays empty), a Save button and a result line. The address the apps use and its reachability
 * show in a line of reserved height above them. Saving keeps the fields on this computer (0600) and pushes them to the
 * relay when one is connected.
 */
import { h } from '../dom.js'
import { integrations, setText, type AppSaved, type AppsState, type AppState } from './integrations-api.js'
import { APP_ROWS } from './integrations-apps-list.js'

let section: HTMLElement | null = null
const built = new Set<string>()

function statusText(app: AppState): string {
  if (!app.configured) return 'Not configured'
  if (!app.reachable) return 'Configured'
  return app.reachable.ok ? 'Configured, reachable' : 'Configured, not reachable'
}

function body(app: AppState): HTMLElement[] {
  const inputs = app.fields.map((f) => (f.multiline
    ? h('textarea', { class: 'ig-input ig-multiline', rows: '3', autocomplete: 'off', spellcheck: 'false', 'data-ig-app-field': f.key, 'aria-label': `${app.title} ${f.label}` })
    : h('input', { class: 'ig-input', type: f.secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', 'data-ig-app-field': f.key, 'aria-label': `${app.title} ${f.label}` })) as HTMLInputElement)
  const result = h('p', { class: 'ig-result', 'data-ig-app-result': app.id, 'aria-live': 'polite' }, '')
  const save = h('button', { class: 'btn', type: 'button', 'data-ig-app-save': app.id }, 'Save')
  save.addEventListener('click', () => void (async () => {
    setText(result, 'Working...')
    result.dataset['tone'] = ''
    try {
      const out = await integrations.saveApp(app.id, Object.fromEntries(app.fields.map((f, i) => [f.key, inputs[i]!.value])))
      for (const [i, f] of app.fields.entries()) if (f.secret) inputs[i]!.value = ''
      setText(result, saveMessage(out))
      result.dataset['tone'] = out.pushed && !out.pushed.ok ? 'bad' : 'ok'
      await load(true)
    } catch (error) {
      setText(result, (error as Error).message)
      result.dataset['tone'] = 'bad'
    }
  })())
  return [
    h('p', { class: 'settings-note', 'data-ig-app-what': app.id }, app.description),
    h('p', { class: 'ig-install' }, h('span', {}, 'Install from '), h('code', { 'data-ig-app-folder': app.id }, app.folder), h('span', {}, ', guide: '),
      h('a', { href: app.doc.url, target: '_blank', rel: 'noopener noreferrer', 'data-ig-app-doc': app.id }, app.doc.path.split('/').pop())),
    h('div', { class: 'ig-fields' }, ...app.fields.map((f, i) => h('label', { class: 'ig-field' },
      h('span', {}, f.label, f.required ? ' (required)' : ''),
      inputs[i]!,
      h('span', { class: 'ig-field-note', 'data-ig-app-field-note': f.key }, '')))),
    // An app with no fields (form.md: publishing is set up in the service block above) has nothing to save.
    h('div', { class: 'ig-buttons' }, ...(app.fields.length > 0 ? [save] : [])),
    result,
  ]
}

function saveMessage(out: AppSaved): string {
  if (!out.pushed) return 'Saved on this computer. The public link uses it while the tunnel runs.'
  return out.pushed.ok ? 'Saved, and sent to the relay.' : `Saved on this computer, but the relay did not take it: ${out.pushed.error ?? 'unknown error'}`
}

/** Fill a row from the server's view without replacing anything that exists (text and attributes only). */
function fillRow(app: AppState): void {
  const block = section?.querySelector<HTMLElement>(`[data-ig-app="${app.id}"]`)
  if (!block) return
  const inner = block.querySelector<HTMLElement>('[data-ig-app-body]')
  if (inner && !built.has(app.id)) {
    inner.replaceChildren(...body(app))
    built.add(app.id)
  }
  const chip = block.querySelector<HTMLElement>('[data-ig-app-state]')
  setText(chip, statusText(app))
  if (chip) chip.dataset['on'] = String(app.configured && app.reachable?.ok === true)
  for (const f of app.fields) {
    const input = block.querySelector<HTMLInputElement>(`[data-ig-app-field="${f.key}"]`) as HTMLInputElement | null
    const note = block.querySelector<HTMLElement>(`[data-ig-app-field-note="${f.key}"]`)
    if (!input) continue
    const placeholder = f.secret ? (f.set ? 'set (write-only)' : 'not set') : ''
    if (input.placeholder !== placeholder) input.placeholder = placeholder
    if (!f.secret && document.activeElement !== input && input.value !== (f.value ?? '')) input.value = f.value ?? ''
    setText(note, f.help ?? '')
  }
  setText(block.querySelector('[data-ig-app-line]'), lineFor(app))
}

function lineFor(app: AppState): string {
  const missing = app.fields.filter((f) => f.required && !f.set).map((f) => f.label)
  const configured = app.configured ? 'configured' : `missing ${missing.join(', ')}`
  const reach = app.reachable ? (app.reachable.ok ? ', address reachable' : `, address ${app.reachable.detail}`) : ''
  return `Status: ${configured}${reach}`
}

export function fillApps(state: AppsState): void {
  if (!section) return
  const kind = section.querySelector<HTMLElement>('[data-ig-apps-base]')
  setText(kind, state.base.url ? `Address the apps use: ${state.base.url} (${state.base.kind})` : 'Address the apps use: none yet')
  setText(section.querySelector('[data-ig-apps-note]'), state.base.note)
  for (const app of state.apps) fillRow(app)
}

async function load(check: boolean): Promise<void> {
  try {
    fillApps(await integrations.apps(check))
  } catch {
    // the server is not reachable; the rows keep their last text
  }
}

export function appsSection(): HTMLElement {
  section = h('div', { class: 'ig-apps', 'data-ig-apps': '' },
    h('h4', { class: 'ig-subhead' }, 'Apps'),
    h('p', { class: 'settings-note' }, 'The apps that run inside Slack, Google Workspace, Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md and Figma. Each needs the fields below and an address the other product can reach: your relay, or the public link while it runs.'),
    h('p', { class: 'ig-apps-base', 'data-ig-apps-base': '' }, 'Address the apps use: checking'),
    h('p', { class: 'ig-apps-note', 'data-ig-apps-note': '' }, ''),
    ...APP_ROWS.map((row) => h('details', { class: 'ig-service ig-app settings-group', 'data-ig-app': row.id },
      h('summary', { class: 'ig-summary' },
        h('span', { class: 'ig-name' }, row.title),
        h('span', { class: 'ig-chip', 'data-ig-app-state': '', 'data-on': 'false' }, 'Checking')),
      h('div', { class: 'ig-body' },
        h('div', { class: 'ig-app-body', 'data-ig-app-body': '' }),
        h('p', { class: 'ig-result', 'data-ig-app-line': '' }, '')))))
  void load(false).then(() => load(true))
  return section
}
