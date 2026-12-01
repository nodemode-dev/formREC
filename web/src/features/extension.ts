/**
 * The extension feature's client side: Settings, Browser extension. A pairing code to copy into the extension's popup,
 * the paired browsers with a Revoke button each, and how to install the extension. The section is built once with the
 * dialog (closed); its rows have fixed heights and the list a reserved height, and every refresh changes text in
 * place or replaces only the list's rows inside that reserved box.
 */
import { token } from '../api.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { playerPanels, settingsSections } from './registry.js'
import { bugReportPanel } from '../bugreport-panel.js'

// Bug report mode: the console, failed requests and device the extension kept while it recorded a tab.
playerPanels.add({ id: 'bugreport', title: 'Bug report', order: 70, render: bugReportPanel })

export interface PairedBrowser { id: string; name: string; browser: string; created: string; lastSeen?: string }

async function call<T>(path: string, method = 'GET'): Promise<T> {
  const res = await fetch(path, { method, headers: { Authorization: `Bearer ${token()}` } })
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? res.statusText)
  return body
}

/** "3 minutes ago", "never": short, for a fixed-width cell. */
export function seen(iso: string | undefined, now = Date.now()): string {
  if (!iso) return 'never used'
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 90) return 'used just now'
  const m = Math.round(s / 60)
  if (m < 90) return `used ${m} minutes ago`
  const hr = Math.round(m / 60)
  if (hr < 36) return `used ${hr} hours ago`
  return `used ${Math.round(hr / 24)} days ago`
}

const BROWSER_LABEL: Record<string, string> = { chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', chromium: 'Chromium', other: 'Browser' }

function render(): HTMLElement {
  const code = h('span', { class: 'settings-value mono', 'data-extension-code': '' }, 'No code yet')
  const expires = h('span', { 'data-extension-expires': '' }, 'Make a code, then paste it into the extension\'s popup. It works once, for ten minutes.')
  const copy = h('button', { class: 'btn', type: 'button', 'data-extension-copy': '', disabled: true }, 'Copy')
  const list = h('ul', { class: 'ext-browsers', 'data-extension-browsers': '', 'aria-label': 'Paired browsers' })
  const empty = h('li', { class: 'ext-empty', 'data-extension-empty': '' }, 'No browser is paired.')
  const count = h('span', { class: 'settings-value mono', 'data-extension-count': '' }, '0')

  const refresh = async (): Promise<void> => {
    const { browsers } = await call<{ browsers: PairedBrowser[] }>('/api/extension/browsers')
    count.textContent = String(browsers.length)
    const rows = browsers.map((b) =>
      h('li', { class: 'ext-browser', 'data-extension-browser': b.id },
        h('span', { class: 'ext-name' }, b.name),
        h('span', { class: 'ext-meta' }, `${BROWSER_LABEL[b.browser] ?? 'Browser'}, ${seen(b.lastSeen)}`),
        h('button', {
          class: 'btn', type: 'button', 'data-extension-revoke': b.id,
          onclick: () => void call(`/api/extension/browsers/${encodeURIComponent(b.id)}`, 'DELETE').then(refresh, () => undefined),
        }, 'Revoke')))
    list.replaceChildren(...(rows.length ? rows : [empty]))
  }

  const make = h('button', {
    class: 'btn', type: 'button', 'data-extension-make': '',
    onclick: async () => {
      try {
        const made = await call<{ pairing: string; expiresAt: number }>('/api/extension/code', 'POST')
        code.textContent = made.pairing
        expires.textContent = `Paste it into the extension's popup before ${new Date(made.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. It works once.`
        copy.removeAttribute('disabled')
      } catch (error) {
        expires.textContent = `Could not make a code: ${(error as Error).message}`
      }
    },
  }, icon('link', 14), 'New code')
  copy.addEventListener('click', () => void navigator.clipboard.writeText(code.textContent ?? '').catch(() => undefined))
  list.append(empty)

  const root = h('div', { class: 'ext-settings', 'data-extension-settings': '' },
    h('div', { class: 'settings-group' },
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Pairing code'), expires), code, make, copy),
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Paired browsers'),
        h('span', {}, 'Each has its own token: it can start recordings and upload them, list and play recordings, and make links. It cannot read Settings or delete anything.')), count)),
    list,
    h('ol', { class: 'settings-steps' },
      h('li', {}, 'Install: in Chrome or Edge open the extensions page, turn on Developer mode, Load unpacked, and choose the extension folder of FormREC (or the zip that node scripts/extension-pack.mjs makes, unzipped).'),
      h('li', {}, 'Pair: make a code here and paste it into the extension\'s popup.'),
      h('li', {}, 'Record: the popup records this tab, a screen, the camera or audio; Alt+Shift+Q is Quick Record. Turn on Bug report in the popup to keep the tab\'s console errors, failed requests and browser details with a tab recording. On Gmail, GitHub, GitLab, Jira, Linear, HubSpot and Zendesk a record button sits on each compose box and FormREC links play inline.')))

  // Fill the list each time Settings opens (the dialog is static in index.html).
  const watch = (): void => {
    const dialog = root.closest('dialog')
    if (!dialog) return
    new MutationObserver(() => { if (dialog.open) void refresh().catch(() => undefined) }).observe(dialog, { attributes: true, attributeFilter: ['open'] })
  }
  queueMicrotask(watch)
  return root
}

settingsSections.add({
  id: 'extension',
  title: 'Browser extension',
  order: 60,
  icon: () => icon('external', 18),
  render,
})
