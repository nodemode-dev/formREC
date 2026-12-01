/**
 * Settings, Redaction: the one switch for walkthrough recordings (src/features/redact/settings.ts), "Cover secrets on
 * the page", on by default. It answers for recordings made with `formrec record` and the MCP record tool; one recording
 * can still be made without it (`formrec record --no-redact`, the tool's autoRedact). The row and the status line have
 * fixed heights and the switch starts in its default (on), so nothing moves when the saved value arrives.
 */
import { token } from './api.js'
import { h } from './dom.js'
import { toggle } from './view-kit.js'

async function call(method: 'GET' | 'PUT', body?: unknown): Promise<{ autoRedact: boolean }> {
  const res = await fetch('/api/redact/settings', {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as { autoRedact?: boolean; error?: string }
  if (!res.ok || typeof json.autoRedact !== 'boolean') throw new Error(json.error ?? res.statusText)
  return { autoRedact: json.autoRedact }
}

export function redactSettings(): HTMLElement {
  const box = h('input', { 'data-redact-setting-auto': '', 'aria-label': 'Cover secrets on the page', checked: '' }) as HTMLInputElement
  box.checked = true
  const status = h('p', { class: 'settings-note prv-setting-status', 'data-redact-setting-status': '', role: 'status' }, '')
  const say = (text: string): void => { if (status.textContent !== text) status.textContent = text }

  box.addEventListener('change', () => {
    const want = box.checked
    void call('PUT', { autoRedact: want })
      .then((v) => { box.checked = v.autoRedact; say('Saved.') })
      .catch((error: Error) => { box.checked = !want; say(error.message) })
  })
  void call('GET').then((v) => { if (box.checked !== v.autoRedact) box.checked = v.autoRedact }).catch((error: Error) => say(error.message))

  return h('div', { class: 'prv-settings', 'data-redact-settings': '' },
    h('p', { class: 'settings-note' }, 'When FormREC records a walkthrough of a website it covers passwords, card and one-time-code fields, and anything that looks like a key, token, card number or email address, before the picture is captured. What it covers never leaves the page.'),
    h('div', { class: 'settings-row' },
      h('div', { class: 'settings-label' }, h('strong', {}, 'Cover secrets on the page'), h('span', {}, 'On by default. One recording can skip it with formrec record --no-redact, or autoRedact: false in the MCP record tool.')),
      toggle(box)),
    status)
}
