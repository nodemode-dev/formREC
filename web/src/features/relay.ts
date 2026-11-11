/**
 * The relay feature's client: Settings, Relay (connect with the relay's address and the enrollment code it printed,
 * status, last sync, errors, sync now, disconnect, the published list) and "Publish to the relay" for the Share
 * dialog (web/src/features/share.ts builds it with relayShareSection). The relay is a server the owner runs so share
 * links work on the internet; this computer stays the source of truth (docs/relay.md).
 * Everything is built when its view is built and filled in place afterwards, in reserved space (zero layout shift).
 */
import { api } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'

interface Published { recordingId: string; title: string; shareId: string; link: string; publishedAt: string }
export interface RelayStatus {
  connected: boolean
  url?: string
  name?: string
  owner?: boolean
  lastSync?: string
  lastError?: { at: string; message: string }
  syncing: boolean
  published: Published[]
}
export interface RecordingRelay { connected: boolean; published: boolean; shared: boolean; link?: string; publishedAt?: string; codes: { email: string; code: string; expiresAt: string }[] }
interface SyncResult { republished: string[]; unpublished: string[]; pulled: number; pushed: number }

export const relayApi = {
  status: () => api.json<RelayStatus>('/api/relay', 'GET'),
  connect: (url: string, code: string, name: string) => api.json<RelayStatus>('/api/relay/connect', 'POST', { url, code, name: name || undefined }),
  disconnect: (unpublish: boolean) => api.json<{ unpublished: string[]; failed: string[] }>('/api/relay', 'DELETE', { unpublish }),
  sync: () => api.json<SyncResult>('/api/relay/sync', 'POST', {}),
  recording: (id: string) => api.json<RecordingRelay>(`/api/relay/recordings/${encodeURIComponent(id)}`, 'GET'),
  publish: (id: string) => api.json<{ link: string; sent: string[]; skipped: string[] }>(`/api/relay/recordings/${encodeURIComponent(id)}`, 'PUT', {}),
  unpublish: (id: string) => api.json<{ removed: boolean }>(`/api/relay/recordings/${encodeURIComponent(id)}`, 'DELETE'),
}

async function copyText(text: string, el: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    el.dataset['copied'] = 'true'
    setTimeout(() => { delete el.dataset['copied'] }, 1400)
  } catch {
    // the clipboard refused; the text stays selectable in its box
  }
}

const set = (el: Element, text: string): void => {
  if (el.textContent !== text) el.textContent = text
}

// ---- Settings, Relay ----

function settingsPage(): HTMLElement {
  const row = (label: string, hint: string, control: HTMLElement): HTMLElement =>
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
  const state = h('span', { class: 'settings-value mono', 'data-relay-state': '' }, 'Not connected')
  const syncState = h('span', { class: 'settings-value mono', 'data-relay-last-sync': '' }, 'Never')
  const url = h('input', { class: 'rl-input', 'data-relay-url': '', placeholder: 'https://relay.example.com', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Relay address' }) as HTMLInputElement
  const code = h('input', { class: 'rl-input rl-mono', 'data-relay-code': '', placeholder: 'FRR-XXXX-XXXX-XXXX', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Enrollment code' }) as HTMLInputElement
  const name = h('input', { class: 'rl-input', 'data-relay-name': '', placeholder: 'This computer', maxlength: '80', 'aria-label': 'Name for this computer' }) as HTMLInputElement
  const note = h('p', { class: 'settings-note rl-note', 'data-relay-note': '', role: 'status' })
  const errorLine = h('p', { class: 'settings-note rl-error', 'data-relay-error': '', role: 'status' })
  const list = h('ul', { class: 'rl-list', 'data-relay-published': '' })
  const connectBtn = h('button', { type: 'button', class: 'btn primary', 'data-relay-connect': '' }, 'Connect') as HTMLButtonElement
  const syncBtn = h('button', { type: 'button', class: 'btn', 'data-relay-sync': '' }, icon('refresh', 14), 'Sync now') as HTMLButtonElement
  const offBtn = h('button', { type: 'button', class: 'btn', 'data-relay-disconnect': '' }, 'Disconnect') as HTMLButtonElement
  const page = h('div', { class: 'rl-settings', 'data-relay-settings': '' },
    h('p', { class: 'settings-note' }, 'A relay is a small server you run (Cloud Run, a VPS, Docker) that makes share links work for anyone on the internet. This computer stays the source of truth: it pushes only what a share page needs, and brings views and comments home. See docs/relay.md.'),
    h('div', { class: 'settings-group' },
      row('Status', 'Whether this computer is enrolled at a relay.', state),
      row('Last sync', 'Every 30 seconds while FormRec runs.', syncState),
      row('Relay address', 'The https address of your relay.', url),
      row('Enrollment code', 'Printed by the relay on its first start, or by "formrec relay enroll". Single use, valid for 24 hours.', code),
      row('Name', 'How this computer is listed on the relay.', name),
    ),
    h('div', { class: 'rl-actions' }, connectBtn, syncBtn, offBtn),
    note,
    errorLine,
    h('h4', { class: 'rl-subhead' }, 'Published recordings'),
    list,
  )
  const paint = (s: RelayStatus): void => {
    set(state, s.connected ? `Connected to ${s.url}${s.owner ? ' (owner key)' : ''}` : 'Not connected')
    set(syncState, s.syncing ? 'Syncing...' : s.lastSync ? new Date(s.lastSync).toLocaleString() : 'Never')
    if (s.connected) url.value = s.url ?? ''
    url.disabled = s.connected
    code.disabled = s.connected
    name.disabled = s.connected
    if (s.connected) code.value = ''
    connectBtn.disabled = s.connected
    syncBtn.disabled = !s.connected
    offBtn.disabled = !s.connected
    set(errorLine, s.lastError ? `Last error (${new Date(s.lastError.at).toLocaleString()}): ${s.lastError.message}` : ' ')
    errorLine.dataset['tone'] = s.lastError ? 'bad' : 'none'
    list.replaceChildren(...(s.published.length === 0
      ? [h('li', { class: 'rl-empty' }, s.connected ? 'Nothing is published yet. Open a shared recording and choose Publish to the relay.' : 'Connect a relay to publish.')]
      : s.published.map((p) => h('li', { class: 'rl-item', 'data-relay-item': p.recordingId },
        h('div', { class: 'rl-item-main' }, h('a', { href: `#/f/${encodeURIComponent(p.recordingId)}` }, p.title || p.recordingId), h('span', { class: 'rl-mono' }, p.link)),
        h('button', { type: 'button', class: 'btn', 'data-relay-copy': p.link }, 'Copy link'),
        h('button', { type: 'button', class: 'btn', 'data-relay-unpublish': p.recordingId }, 'Unpublish')))))
  }
  const load = (): void => { void relayApi.status().then(paint, (err: Error) => set(note, err.message)) }
  const run = (busy: string, work: () => Promise<unknown>, done: string): void => {
    set(note, busy)
    void work().then(() => { set(note, done); load() }, (err: Error) => { set(note, err.message); load() })
  }
  page.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-relay-connect]')) run('Connecting...', () => relayApi.connect(url.value, code.value, name.value), 'Connected.')
    else if (t.closest('[data-relay-sync]')) {
      set(note, 'Syncing...')
      void relayApi.sync().then((r) => { set(note, `Synced: ${r.pulled} from the relay, ${r.pushed} sent, ${r.republished.length} republished.`); load() }, (err: Error) => { set(note, err.message); load() })
    } else if (t.closest('[data-relay-disconnect]')) {
      if (!confirm('Disconnect from the relay? Choose OK to also take every published recording off it first; Cancel keeps this computer connected.')) return
      run('Disconnecting...', () => relayApi.disconnect(true), 'Disconnected.')
    } else if (t.closest('[data-relay-unpublish]')) {
      const id = t.closest<HTMLElement>('[data-relay-unpublish]')!.dataset['relayUnpublish']!
      run('Taking it off the relay...', () => relayApi.unpublish(id), 'Unpublished.')
    } else if (t.closest('[data-relay-copy]')) {
      const b = t.closest<HTMLElement>('[data-relay-copy]')!
      void copyText(b.dataset['relayCopy']!, b)
    }
  })
  load()
  return page
}

settingsSections.add({
  id: 'relay',
  title: 'Relay',
  order: 35,
  icon: () => icon('link', 18),
  render: settingsPage,
})

// ---- the Share dialog's "Publish to the relay" ----

export interface RelayShareSection {
  el: HTMLElement
  /** Fill the section from the server; resolves with whether the recording is published. */
  refresh(): Promise<boolean>
  /** Called after a publish or unpublish, so the dialog can ask for its links again. */
  onChange: () => void
}

export function relayShareSection(recordingId: string, recTitle: string): RelayShareSection {
  const link = h('input', { class: 'rl-input rl-mono', readonly: true, 'data-relay-share-link': '', 'aria-label': 'Public link on the relay', value: '' }) as HTMLInputElement
  const copyBtn = h('button', { type: 'button', class: 'sh-btn is-primary', 'data-relay-share-copy': '' }, icon('link', 14), 'Copy public link') as HTMLButtonElement
  const publishBtn = h('button', { type: 'button', class: 'sh-btn', 'data-relay-share-publish': '' }, icon('external', 14), h('span', { 'data-relay-share-publish-label': '' }, 'Publish to the relay')) as HTMLButtonElement
  const offBtn = h('button', { type: 'button', class: 'sh-btn is-danger', 'data-relay-share-unpublish': '' }, 'Take off the relay') as HTMLButtonElement
  const note = h('p', { class: 'sh-note rl-share-note', 'data-relay-share-note': '', role: 'status' })
  const codes = h('ul', { class: 'rl-codes', 'data-relay-share-codes': '' })
  const el = h('section', { class: 'sh-section rl-share', 'data-share-section': 'relay', 'data-relay-share': recordingId },
    h('h3', { class: 'sh-h3' }, 'On the internet (your relay)'),
    h('div', { class: 'sh-row' }, link, copyBtn),
    h('div', { class: 'sh-row' }, publishBtn, offBtn),
    note,
    codes,
  )
  const section: RelayShareSection = { el, onChange: () => undefined, refresh: async () => false }
  const paint = (r: RecordingRelay): void => {
    link.value = r.link ?? ''
    link.placeholder = r.connected ? (r.shared ? 'Publish to get a public link' : 'Share this recording first') : 'Connect a relay in Settings, Relay'
    copyBtn.disabled = !r.published
    publishBtn.disabled = !r.connected || !r.shared
    set(publishBtn.querySelector('[data-relay-share-publish-label]')!, r.published ? 'Update on the relay' : 'Publish to the relay')
    offBtn.disabled = !r.published
    el.dataset['published'] = String(r.published)
    set(note, !r.connected ? 'No relay is connected. Settings, Relay explains how to run one.' : r.published ? `Published ${new Date(r.publishedAt ?? Date.now()).toLocaleString()}. It updates when you save, and comments made there come home.` : r.shared ? `"${recTitle}" is only on this network until you publish it.` : 'Share this recording first (below), then publish it.')
    codes.replaceChildren(...r.codes.map((c) => h('li', { class: 'rl-code', 'data-relay-share-code': c.email }, h('span', {}, c.email), h('strong', { class: 'rl-mono' }, c.code))))
  }
  section.refresh = async () => {
    const r = await relayApi.recording(recordingId).catch((err: Error) => { set(note, err.message); return undefined })
    if (r) paint(r)
    return r?.published ?? false
  }
  el.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-relay-share-copy]') && link.value) void copyText(link.value, copyBtn)
    else if (t.closest('[data-relay-share-publish]')) {
      set(note, 'Publishing...')
      void relayApi.publish(recordingId).then((r) => { set(note, `Published (${r.sent.length} files sent, ${r.skipped.length} already there).`); return section.refresh() }).then(() => section.onChange(), (err: Error) => set(note, err.message))
    } else if (t.closest('[data-relay-share-unpublish]')) {
      if (!confirm('Take this recording off the relay? Its public link stops working at once.')) return
      void relayApi.unpublish(recordingId).then(() => section.refresh()).then(() => section.onChange(), (err: Error) => set(note, err.message))
    }
  })
  return section
}
