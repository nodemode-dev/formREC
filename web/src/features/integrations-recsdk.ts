/**
 * Settings, Integrations, "Recorder SDK apps" (R1-55, R4-81): the apps that let a site record into your library through
 * the relay's hosted recorder. Create an app (name, allowed origins, Standard or Custom UI), set its guest limits and
 * optional public keys, and copy the snippets for the page and for the server that signs tokens. Built once when Settings
 * is assembled and filled in place from GET /api/integrations/recsdk: each app is one element, kept and updated by id; a
 * field being typed in is never overwritten. The list lives in a box of reserved height. The pairing SDK (the section
 * above, formrec-sdk.js on this computer) is a different thing; docs/recorder-sdk.md says how they relate.
 */
import { h } from '../dom.js'
import { call, setText } from './integrations-api.js'

interface Key { kid: string; alg: string; created: string }
interface App {
  id: string; name: string; origins: string[]; mode: 'standard' | 'custom'; auth: 'public' | 'keypair'; keys: Key[]
  limits: { guestCount: number; guestSeconds: number }; created: string
}
interface RState { apps: App[]; relay: { connected: boolean; owner: boolean; url?: string; synced: boolean } }
interface Reply extends Partial<RState> { push?: { pushed: boolean; error?: string }; privateKey?: string; key?: Key }

const api = {
  state: () => call<RState>('/recsdk'),
  create: (b: Record<string, unknown>) => call<Reply>('/recsdk/apps', { method: 'POST', body: JSON.stringify(b) }),
  update: (id: string, b: Record<string, unknown>) => call<Reply>(`/recsdk/apps/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
  remove: (id: string) => call<Reply>(`/recsdk/apps/${id}`, { method: 'DELETE' }),
  addKey: (id: string, publicKey?: string) => call<Reply>(`/recsdk/apps/${id}/keys`, { method: 'POST', body: JSON.stringify(publicKey ? { publicKey } : {}) }),
  removeKey: (id: string, kid: string) => call<Reply>(`/recsdk/apps/${id}/keys/${kid}`, { method: 'DELETE' }),
  push: () => call<Reply>('/recsdk/push', { method: 'POST', body: '{}' }),
}

const PLACEHOLDER_RELAY = 'https://your-relay.example.com'

export function pageSnippet(app: App, relay: string): string {
  const head = `<script src="${relay}/sdk/formrec-record-sdk.js"></script>`
  if (app.mode === 'custom') {
    return `${head}\n<script>\n  FormRec.setup({ appId: '${app.id}' }).then(async (sdk) => {\n    const recorder = sdk.createRecorder({ kind: 'screen-camera' })\n    recorder.on('complete', (video) => console.log(video.shareUrl))\n    // your own buttons call: await recorder.start(); recorder.pause(); recorder.resume(); await recorder.stop()\n  })\n</script>`
  }
  const jwt = app.auth === 'keypair' ? `, jwt: '<the token your server signs>'` : ''
  return `${head}\n<button id="record">Record</button>\n<script>\n  FormRec.setup({ appId: '${app.id}'${jwt} }).then((sdk) => {\n    if (!sdk.isSupported()) return\n    sdk.configureButton({ element: document.getElementById('record'), hooks: {\n      onComplete: (video) => console.log(video.shareUrl, video.html),\n    } })\n  })\n</script>`
}

export function serverSnippet(app: App, relay: string): string {
  return `// Node, no dependencies. PRIVATE_KEY is the private key of one of this app's public keys.\nimport { createSign } from 'node:crypto'\nconst b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')\nexport function recorderToken(userId, privateKeyPem) {\n  const head = b64({ alg: 'ES256', typ: 'JWT' }) // RS256 for an RSA key\n  const body = b64({ iss: '${app.id}', aud: '${relay}', sub: userId, exp: Math.floor(Date.now() / 1000) + 300 })\n  const sig = createSign('SHA256').update(head + '.' + body).sign({ key: privateKeyPem, dsaEncoding: 'ieee-p1363' }) // drop dsaEncoding for RS256\n  return head + '.' + body + '.' + sig.toString('base64url')\n}`
}

let root: HTMLElement | null = null
let relayUrl = PLACEHOLDER_RELAY
const items = new Map<string, { el: HTMLElement; update(app: App): void }>()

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

function pushNote(r: Reply): string {
  if (r.push?.error) return ` Saved here; the relay says: ${r.push.error}`
  if (r.push && !r.push.pushed) return ' Saved here; it reaches the relay once one is connected.'
  return ''
}

function field(label: string, control: HTMLElement): HTMLElement {
  return h('label', { class: 'ig-field' }, h('span', {}, label), control)
}

function copy(button: HTMLElement, text: () => string): void {
  button.addEventListener('click', () => {
    void navigator.clipboard.writeText(text()).then(() => {
      button.dataset['copied'] = 'true'
      setTimeout(() => { delete button.dataset['copied'] }, 1400)
    }, () => undefined)
  })
}

function buildItem(app0: App, result: HTMLElement): { el: HTMLElement; update(app: App): void } {
  let app = app0
  const name = h('strong', { 'data-rs-name': '' }, app.name)
  const chip = h('span', { class: 'ig-chip', 'data-rs-mode': '' }, '')
  const idText = h('code', { class: 'rs-id', 'data-rs-id': app.id }, app.id)
  const origins = h('input', { class: 'ig-input', type: 'text', 'data-rs-origins': '', placeholder: 'https://app.example.com, http://localhost:3000', 'aria-label': 'Allowed origins' }) as HTMLInputElement
  const mode = h('select', { class: 'ig-input', 'data-rs-mode-select': '', 'aria-label': 'Mode' }, h('option', { value: 'standard' }, 'Standard (hosted recorder)'), h('option', { value: 'custom' }, 'Custom UI (your controls)')) as HTMLSelectElement
  const auth = h('select', { class: 'ig-input', 'data-rs-auth': '', 'aria-label': 'Authentication' }, h('option', { value: 'public' }, 'Public app id'), h('option', { value: 'keypair' }, 'Signed token (key pair)')) as HTMLSelectElement
  const count = h('input', { class: 'ig-input', type: 'number', min: '0', 'data-rs-guest-count': '', 'aria-label': 'Guest recordings allowed, 0 for no limit' }) as HTMLInputElement
  const seconds = h('input', { class: 'ig-input', type: 'number', min: '0', 'data-rs-guest-seconds': '', 'aria-label': 'Guest recording length in seconds, 0 for no limit' }) as HTMLInputElement
  const keys = h('ul', { class: 'rs-keys', 'data-rs-keys': '' })
  const pem = h('textarea', { class: 'ig-input rs-pem', 'data-rs-pem': '', placeholder: '-----BEGIN PUBLIC KEY-----', spellcheck: 'false', 'aria-label': 'Public key in PEM form' }) as HTMLTextAreaElement
  const secret = h('p', { class: 'ig-result ig-secret rs-secret', 'data-rs-private': '' }, '')
  const kind = h('select', { class: 'ig-input', 'data-rs-snippet-kind': '', 'aria-label': 'Snippet' }, h('option', { value: 'page' }, 'Page'), h('option', { value: 'server' }, 'Server token')) as HTMLSelectElement
  const snippet = h('textarea', { class: 'ig-input rs-snippet', readonly: true, 'data-rs-snippet': '', spellcheck: 'false', 'aria-label': 'Snippet to copy' }) as HTMLTextAreaElement
  const copyId = h('button', { class: 'btn', type: 'button', 'data-rs-copy-id': '' }, 'Copy app id')
  const copySnippet = h('button', { class: 'btn', type: 'button', 'data-rs-copy-snippet': '' }, 'Copy snippet')
  const remove = h('button', { class: 'btn ig-quiet', type: 'button', 'data-rs-remove': '' }, 'Remove app')
  const addKey = h('button', { class: 'btn', type: 'button', 'data-rs-add-key': '' }, 'Add public key')
  const makeKey = h('button', { class: 'btn', type: 'button', 'data-rs-make-key': '' }, 'Generate a key pair')

  const save = (patch: Record<string, unknown>, said: string) => void act(result, async () => { const r = await api.update(app.id, patch); return `${said}${pushNote(r)}` })
  origins.addEventListener('change', () => save({ origins: origins.value.split(/[\s,]+/).filter(Boolean) }, 'Origins saved.'))
  mode.addEventListener('change', () => save({ mode: mode.value }, 'Mode saved.'))
  auth.addEventListener('change', () => save({ auth: auth.value }, 'Authentication saved.'))
  count.addEventListener('change', () => save({ guestCount: Number(count.value) || 0 }, 'Guest limit saved.'))
  seconds.addEventListener('change', () => save({ guestSeconds: Number(seconds.value) || 0 }, 'Guest length saved.'))
  copy(copyId, () => app.id)
  copy(copySnippet, () => snippet.value)
  remove.addEventListener('click', () => void act(result, async () => { const r = await api.remove(app.id); return `Removed.${pushNote(r)}` }))
  addKey.addEventListener('click', () => void act(result, async () => { const r = await api.addKey(app.id, pem.value.trim()); pem.value = ''; return `Key added.${pushNote(r)}` }))
  makeKey.addEventListener('click', () => void act(result, async () => {
    const r = await api.addKey(app.id)
    setText(secret, r.privateKey ? `Private key (shown once, keep it on your server):\n${r.privateKey}` : '')
    return `Key pair made. The public half is registered.${pushNote(r)}`
  }))
  keys.addEventListener('click', (e) => {
    const kid = (e.target as HTMLElement).closest<HTMLElement>('[data-rs-remove-key]')?.dataset['rsRemoveKey']
    if (kid) void act(result, async () => { const r = await api.removeKey(app.id, kid); return `Key removed.${pushNote(r)}` })
  })
  const draw = (): void => {
    const text = kind.value === 'server' ? serverSnippet(app, relayUrl) : pageSnippet(app, relayUrl)
    if (snippet.value !== text) snippet.value = text
  }
  kind.addEventListener('change', draw)

  const el = h('li', { class: 'rs-item', 'data-rs-app': app.id },
    h('details', { class: 'rs-details' },
      h('summary', { class: 'ig-summary rs-summary' }, h('span', { class: 'rs-title' }, name, idText), chip),
      h('div', { class: 'ig-body' },
        h('div', { class: 'ig-fields' }, field('Allowed origins', origins), field('Mode', mode), field('Authentication', auth), field('Guest recordings (0 for no limit)', count), field('Guest length in seconds (0 for no limit)', seconds)),
        h('p', { class: 'settings-note' }, 'Origins are checked on every call. A Standard app can only be embedded by these origins. Limits apply to visitors without a signed token.'),
        h('h5', { class: 'rs-sub' }, 'Public keys'),
        keys, field('Paste a public key (RSA 2048 bits or more, or P-256)', pem),
        h('div', { class: 'ig-buttons' }, addKey, makeKey), secret,
        h('h5', { class: 'rs-sub' }, 'Snippets'),
        h('div', { class: 'ig-fields' }, field('Snippet', kind)), snippet,
        h('div', { class: 'ig-buttons' }, copyId, copySnippet, remove)),
    ))

  const update = (next: App): void => {
    app = next
    setText(name, app.name)
    setText(chip, app.mode === 'standard' ? 'Standard' : 'Custom UI')
    const focus = document.activeElement
    if (focus !== origins) origins.value = app.origins.join(', ')
    if (focus !== mode) mode.value = app.mode
    if (focus !== auth) auth.value = app.auth
    if (focus !== count) count.value = String(app.limits.guestCount)
    if (focus !== seconds) seconds.value = String(app.limits.guestSeconds)
    const sig = JSON.stringify(app.keys)
    if (keys.dataset['sig'] !== sig) {
      keys.dataset['sig'] = sig
      keys.replaceChildren(...(app.keys.length === 0 ? [h('li', { class: 'ig-empty' }, 'No keys. The app id alone is enough.')] : app.keys.map((k) =>
        h('li', { class: 'rs-key', 'data-rs-key': k.kid }, h('code', {}, `${k.kid}  ${k.alg}`), h('button', { class: 'btn ig-quiet', type: 'button', 'data-rs-remove-key': k.kid }, 'Remove')))))
    }
    draw()
  }
  update(app)
  return { el, update }
}

export async function refresh(): Promise<void> {
  if (!root) return
  let state: RState
  try {
    state = await api.state()
  } catch {
    return
  }
  const r = root
  relayUrl = state.relay.url ?? PLACEHOLDER_RELAY
  setText(r.querySelector('[data-rs-relay]'), !state.relay.connected ? 'No relay connected (Settings, Relay)' : !state.relay.owner ? 'Connected with a non-owner key: apps cannot be registered' : state.relay.synced ? `On ${state.relay.url}` : 'Waiting to reach the relay')
  const list = r.querySelector<HTMLElement>('[data-rs-apps]')!
  const result = r.querySelector<HTMLElement>('[data-ig-result="recsdk"]')!
  const empty = list.querySelector('[data-rs-empty]') as HTMLElement | null
  if (empty) empty.hidden = state.apps.length > 0
  const ids = new Set(state.apps.map((a) => a.id))
  for (const [id, item] of items) if (!ids.has(id)) { item.el.remove(); items.delete(id) }
  for (const app of state.apps) {
    const have = items.get(app.id)
    if (have) have.update(app)
    else {
      const item = buildItem(app, result)
      items.set(app.id, item)
      list.append(item.el)
    }
  }
}

export function recsdkSettings(): HTMLElement {
  const name = h('input', { class: 'ig-input', type: 'text', placeholder: 'My site', 'data-rs-new-name': '', 'aria-label': 'App name' }) as HTMLInputElement
  const origins = h('input', { class: 'ig-input', type: 'text', placeholder: 'https://app.example.com', 'data-rs-new-origins': '', 'aria-label': 'Allowed origins, separated by commas' }) as HTMLInputElement
  const mode = h('select', { class: 'ig-input', 'data-rs-new-mode': '', 'aria-label': 'Mode' }, h('option', { value: 'standard' }, 'Standard (hosted recorder)'), h('option', { value: 'custom' }, 'Custom UI (your controls)')) as HTMLSelectElement
  const result = h('p', { class: 'ig-result', 'data-ig-result': 'recsdk', 'aria-live': 'polite' }, '')
  const create = h('button', { class: 'btn', type: 'button', 'data-rs-create': '' }, 'Create app')
  create.addEventListener('click', () => void act(result, async () => {
    const r = await api.create({ name: name.value.trim() || 'My site', origins: origins.value.split(/[\s,]+/).filter(Boolean), mode: mode.value })
    name.value = ''
    origins.value = ''
    return `Created. Open the app below for its id and snippets.${pushNote(r)}`
  }))
  const list = h('ul', { class: 'ig-list rs-list', 'data-rs-apps': '' }, h('li', { class: 'ig-empty', 'data-rs-empty': '' }, 'No apps yet.'))
  root = h('div', { class: 'rs-section', 'data-rs-section': '' },
    h('h4', { class: 'ig-subhead' }, 'Recorder SDK apps'),
    h('p', { class: 'settings-note' }, 'Let your own site record the screen and camera in the visitor\'s browser, through your relay, with a record button or your own controls. Recordings reach this library on the next relay sync. The section above pairs a page on this computer instead; this one is for pages on the internet.'),
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Relay'), h('span', {}, 'The apps run on your relay.')), h('span', { class: 'settings-value', 'data-rs-relay': '' }, 'Checking')),
    h('div', { class: 'ig-fields' }, field('Name', name), field('Allowed origins', origins), field('Mode', mode)),
    h('div', { class: 'ig-buttons' }, create),
    result,
    list)
  void refresh()
  setInterval(() => { if (root?.closest('dialog')?.hasAttribute('open')) void refresh() }, 5000)
  return root
}
