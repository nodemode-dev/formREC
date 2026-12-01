/**
 * The tunnel feature's client side: Settings, Public link (status, start and stop, the provider, the current link with
 * Copy, cloudflared's install help and download), and "Make a public link" in the Share dialog while the tunnel is off.
 * Every row exists when the section is built and the values are written in place, so nothing moves when the status
 * arrives: the provider's own fields are stacked in one grid cell (the tallest sets the height), and the notes keep
 * their lines.
 */
import { api } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { settingsSections } from './registry.js'
import { shareDialogSlots } from './share.js'

type Provider = 'quick' | 'named' | 'custom'
type State = 'off' | 'starting' | 'running' | 'restarting' | 'error'
interface Status {
  state: State; url?: string; error?: string; recent: string[]; restarts: number
  provider: Provider; on: boolean; hasToken: boolean; linkChanges: boolean
  cloudflared: { found: boolean; path?: string; version?: string }
  install: { os: string; steps: string[] }
}
interface Settings {
  provider: Provider
  named: { hostname: string }
  custom: { preset: 'tailscale' | 'ngrok' | 'other'; command: string; pattern: string }
  on: boolean
}
interface Preset { id: 'tailscale' | 'ngrok'; label: string; command: string; pattern: string; help: string }
interface Snapshot { status: Status; settings: Settings; presets: Preset[] }

export const tunnelApi = {
  get: () => api.json<Snapshot>('/api/tunnel', 'GET'),
  settings: (patch: Record<string, unknown>) => api.json<Snapshot>('/api/tunnel/settings', 'PUT', patch),
  setToken: (token: string) => api.json<Snapshot>('/api/tunnel/token', 'PUT', { token }),
  removeToken: () => api.json<Snapshot>('/api/tunnel/token', 'DELETE'),
  start: () => api.json<Snapshot>('/api/tunnel/start', 'POST'),
  stop: () => api.json<Snapshot>('/api/tunnel/stop', 'POST'),
  download: () => api.json<Snapshot>('/api/tunnel/download', 'POST'),
}

const STATE_TEXT: Record<State, string> = { off: 'Off', starting: 'Starting', running: 'On', restarting: 'Restarting', error: 'Stopped with an error' }
const PROVIDER_TEXT: Record<Provider, string> = {
  quick: 'Cloudflare quick tunnel',
  named: 'Cloudflare named tunnel',
  custom: 'Tailscale, ngrok or a command',
}

function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

async function copy(text: string, el: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    el.dataset['copied'] = 'true'
    setTimeout(() => { delete el.dataset['copied'] }, 1400)
    return true
  } catch {
    return false
  }
}

const row = (label: string, hint: string, ...controls: (Node | null)[]): HTMLElement =>
  h('div', { class: 'settings-row tn-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), ...controls)

// ---- Settings, Public link ----

function settingsPage(): HTMLElement {
  const state = h('span', { class: 'settings-value mono tn-state', 'data-tunnel-state': 'off' }, 'Checking')
  const toggle = h('button', { type: 'button', class: 'btn tn-btn', 'data-tunnel-toggle': '', disabled: true }, 'Turn on') as HTMLButtonElement
  const url = h('code', { class: 'tn-url', 'data-tunnel-url': '' }, 'No link while the tunnel is off')
  const copyButton = h('button', { type: 'button', class: 'btn btn-copy tn-btn', 'data-tunnel-copy': '', disabled: true }, h('span', { class: 'copy-label' }, 'Copy'), h('span', { class: 'copied-label' }, 'Copied')) as HTMLButtonElement
  const changes = h('p', { class: 'settings-note tn-note', 'data-tunnel-changes': '' }, ' ')
  const provider = h('select', { 'data-tunnel-provider': '', 'aria-label': 'Provider' }, ...(['quick', 'named', 'custom'] as Provider[]).map((p) => h('option', { value: p }, PROVIDER_TEXT[p]))) as HTMLSelectElement

  const cfState = h('span', { class: 'tn-cf-state', 'data-tunnel-cf': '' }, 'Looking for cloudflared')
  const download = h('button', { type: 'button', class: 'btn tn-btn', 'data-tunnel-download': '', disabled: true }, icon('download', 14), 'Download cloudflared') as HTMLButtonElement
  const install = h('p', { class: 'settings-note tn-install', 'data-tunnel-install': '' }, ' ')

  const hostname = h('input', { class: 'tn-input', 'data-tunnel-field': 'named.hostname', placeholder: 'videos.example.com', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Host name' }) as HTMLInputElement
  const token = h('input', { class: 'tn-input', type: 'password', 'data-tunnel-token': '', placeholder: 'Tunnel token', autocomplete: 'off', 'aria-label': 'Tunnel token' }) as HTMLInputElement
  const saveToken = h('button', { type: 'button', class: 'btn tn-btn', 'data-tunnel-token-save': '' }, 'Save token') as HTMLButtonElement
  const clearToken = h('button', { type: 'button', class: 'btn btn-ghost tn-btn', 'data-tunnel-token-clear': '', disabled: true }, 'Remove') as HTMLButtonElement
  const tokenState = h('span', { class: 'tn-hint', 'data-tunnel-token-state': '' }, ' ')

  const preset = h('select', { 'data-tunnel-field': 'custom.preset', 'aria-label': 'Preset' },
    h('option', { value: 'tailscale' }, 'Tailscale Funnel'), h('option', { value: 'ngrok' }, 'ngrok'), h('option', { value: 'other' }, 'Another command')) as HTMLSelectElement
  const command = h('input', { class: 'tn-input tn-mono', 'data-tunnel-field': 'custom.command', placeholder: 'tailscale funnel {port}', spellcheck: 'false', 'aria-label': 'Command' }) as HTMLInputElement
  const pattern = h('input', { class: 'tn-input tn-mono', 'data-tunnel-field': 'custom.pattern', placeholder: 'https://[a-z0-9.-]+\\.ts\\.net', spellcheck: 'false', 'aria-label': 'URL pattern' }) as HTMLInputElement
  const presetHelp = h('p', { class: 'settings-note tn-preset-help', 'data-tunnel-preset-help': '' }, ' ')

  const panels = h('div', { class: 'tn-panels', 'data-tunnel-panels': '' },
    h('div', { class: 'tn-panel', 'data-tunnel-panel': 'quick' },
      h('p', { class: 'tn-panel-text' }, 'Needs nothing but cloudflared. The link is random and lasts until the tunnel stops; the next start makes a new one.')),
    h('div', { class: 'tn-panel', 'data-tunnel-panel': 'named' },
      h('label', { class: 'tn-field' }, h('span', {}, 'Host name'), hostname),
      h('label', { class: 'tn-field' }, h('span', {}, 'Token'), h('span', { class: 'tn-inline' }, token, saveToken, clearToken)),
      tokenState,
      h('p', { class: 'settings-note' }, 'In Cloudflare Zero Trust, create a tunnel, copy its token, and route your host name to http://127.0.0.1:8776. The token is stored on this computer only and is never shown again.')),
    h('div', { class: 'tn-panel', 'data-tunnel-panel': 'custom' },
      h('label', { class: 'tn-field' }, h('span', {}, 'Preset'), preset),
      h('label', { class: 'tn-field' }, h('span', {}, 'Command'), command),
      h('label', { class: 'tn-field' }, h('span', {}, 'URL pattern'), pattern),
      presetHelp),
  )

  const message = h('p', { class: 'settings-note tn-message', 'data-tunnel-message': '', role: 'status' }, ' ')
  const recent = h('pre', { class: 'tn-log', 'data-tunnel-log': '' }, ' ')

  const page = h('div', { class: 'tn-settings', 'data-tunnel-settings': '' },
    h('div', { class: 'settings-group' },
      row('Public link', 'A link anyone can open from anywhere, with no server. The recordings stay on this computer; the link works while FormREC and the tunnel run.', h('span', { class: 'tn-inline' }, state, toggle)),
      h('div', { class: 'settings-row tn-row tn-row-url' },
        h('div', { class: 'settings-label' }, h('strong', {}, 'Current link'), h('span', {}, 'The share links start with it.')),
        h('span', { class: 'tn-inline tn-full' }, url, copyButton)),
      row('Provider', 'How the link reaches this computer.', provider),
    ),
    changes,
    h('div', { class: 'settings-group tn-details' }, panels),
    h('div', { class: 'settings-group' },
      row('cloudflared', 'The program for Cloudflare tunnels.', h('span', { class: 'tn-inline tn-grow' }, cfState, download)),
    ),
    install,
    message,
    recent,
  )

  let snap: Snapshot | undefined
  let polling: ReturnType<typeof setInterval> | undefined
  let busy = false

  const paint = (s: Snapshot): void => {
    snap = s
    const st = s.status
    const live = st.state === 'starting' || st.state === 'running' || st.state === 'restarting'
    state.dataset['tunnelState'] = st.state
    setText(state, st.restarts > 0 && st.state === 'restarting' ? `Restarting (${st.restarts})` : STATE_TEXT[st.state])
    setText(toggle, busy ? (live ? 'Turning off' : 'Turning on') : live ? 'Turn off' : 'Turn on')
    toggle.disabled = busy
    setText(url, st.url ?? (live ? 'Waiting for the address' : 'No link while the tunnel is off'))
    url.dataset['ready'] = String(Boolean(st.url))
    copyButton.disabled = !st.url
    provider.value = s.settings.provider
    provider.disabled = false
    for (const p of panels.querySelectorAll<HTMLElement>('[data-tunnel-panel]')) p.dataset['active'] = String(p.dataset['tunnelPanel'] === s.settings.provider)
    const need = s.settings.provider !== 'custom'
    cfState.closest<HTMLElement>('.tn-row')!.dataset['needed'] = String(need)
    setText(cfState, st.cloudflared.found ? `Found: ${st.cloudflared.version ?? st.cloudflared.path}` : 'Not found on PATH or in the FormREC folder')
    download.disabled = busy || st.cloudflared.found || !need
    setText(install, st.cloudflared.found || !need ? ' ' : `Install on ${st.install.os}: ${st.install.steps.join('; ')}. Or use the button to fetch the latest release from GitHub into the FormREC folder.`)
    setText(changes, s.settings.provider === 'quick' ? 'A quick tunnel\'s link changes every time it starts; the link shown above is always the current one, and earlier links stop working.' : s.settings.provider === 'named' ? 'A named tunnel keeps its link: it is your own host name.' : ' ')
    if (document.activeElement !== hostname) hostname.value = s.settings.named.hostname
    if (document.activeElement !== command) command.value = s.settings.custom.command
    if (document.activeElement !== pattern) pattern.value = s.settings.custom.pattern
    preset.value = s.settings.custom.preset
    setText(presetHelp, s.presets.find((p) => p.id === s.settings.custom.preset)?.help ?? 'Any command that prints the public https address; {port} is replaced by the local port.')
    setText(tokenState, st.hasToken ? 'A token is saved.' : 'No token saved.')
    clearToken.disabled = !st.hasToken
    if (st.error) setText(message, st.error)
    setText(recent, st.state === 'error' || st.state === 'restarting' ? st.recent.slice(-6).join('\n') || ' ' : ' ')
    if ((st.state === 'starting' || st.state === 'restarting') && !polling) polling = setInterval(() => { if (page.isConnected) void load(); else stopPolling() }, 1200)
    if (st.state !== 'starting' && st.state !== 'restarting') stopPolling()
  }
  const stopPolling = (): void => { if (polling) clearInterval(polling); polling = undefined }
  const say = (text: string): void => setText(message, text || ' ')
  const load = async (): Promise<void> => { try { paint(await tunnelApi.get()) } catch { say('The public link is not available.') } }
  const act = async (work: () => Promise<Snapshot>, doing: string): Promise<void> => {
    busy = true
    if (snap) paint(snap)
    say(doing)
    try {
      paint(await work())
      say(' ')
    } catch (error) {
      say((error as Error).message)
    } finally {
      busy = false
      if (snap) paint(snap)
    }
  }
  const patch = (body: Record<string, unknown>): Promise<void> => act(() => tunnelApi.settings(body), 'Saving...')

  toggle.addEventListener('click', () => {
    const live = snap && (snap.status.state === 'running' || snap.status.state === 'starting' || snap.status.state === 'restarting')
    void act(() => (live ? tunnelApi.stop() : tunnelApi.start()), live ? 'Turning off...' : 'Turning on, this can take a few seconds...')
  })
  copyButton.addEventListener('click', () => { if (snap?.status.url) void copy(snap.status.url, copyButton).then((ok) => { if (!ok) say('The clipboard refused; select the link and copy it.') }) })
  provider.addEventListener('change', () => void patch({ provider: provider.value }))
  download.addEventListener('click', () => void act(() => tunnelApi.download(), 'Downloading cloudflared...'))
  hostname.addEventListener('change', () => void patch({ named: { hostname: hostname.value } }))
  command.addEventListener('change', () => void patch({ custom: { command: command.value, preset: 'other' } }))
  pattern.addEventListener('change', () => void patch({ custom: { pattern: pattern.value, preset: 'other' } }))
  preset.addEventListener('change', () => {
    const p = snap?.presets.find((x) => x.id === preset.value)
    void patch({ custom: p ? { preset: p.id, command: p.command, pattern: p.pattern } : { preset: 'other' } })
  })
  saveToken.addEventListener('click', () => {
    const value = token.value
    token.value = ''
    if (value) void act(() => tunnelApi.setToken(value), 'Saving the token...')
  })
  clearToken.addEventListener('click', () => void act(() => tunnelApi.removeToken(), 'Removing the token...'))
  void load()
  return page
}

settingsSections.add({
  id: 'public-link',
  title: 'Public link',
  order: 35,
  icon: () => icon('external', 18),
  render: settingsPage,
})

// ---- the Share dialog: "Make a public link" while the tunnel is off ----

shareDialogSlots.push((dialog, slot) => {
  const text = h('span', { class: 'tn-share-text', 'data-tunnel-share-text': '' }, ' ')
  const make = h('button', { type: 'button', class: 'sh-btn', 'data-tunnel-make': '', disabled: true }, icon('link', 14), h('span', {}, 'Make a public link')) as HTMLButtonElement
  slot.append(text, make)
  let busy = false
  const paint = (s: Snapshot): void => {
    const live = s.status.state === 'running' || s.status.state === 'starting' || s.status.state === 'restarting'
    make.disabled = busy || live
    make.hidden = false
    make.dataset['state'] = s.status.state
    setText(text, s.status.state === 'running' ? 'A public link is on: anyone with it can open this recording from anywhere.' : s.status.state === 'error' ? `The public link did not start: ${s.status.error ?? 'see Settings, Public link'}` : live ? 'The public link is starting' : 'Only on this network now. A public link works from anywhere, with no server.')
  }
  const refresh = (): void => { void tunnelApi.get().then(paint, () => setText(text, 'The public link is not available.')) }
  dialog.addEventListener('formrec:share-open', refresh)
  make.addEventListener('click', () => {
    busy = true
    make.disabled = true
    setText(text, 'Making the link, this can take a few seconds')
    void tunnelApi.start().then((s) => { busy = false; paint(s); dialog.dispatchEvent(new Event('formrec:share-open')) }, (error: Error) => { busy = false; setText(text, error.message); make.disabled = false })
  })
})
