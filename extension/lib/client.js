/*
 * The extension's only way to FormRec: http://127.0.0.1:<port>/api/extension/... with the paired browser's own token.
 * The pairing (port and token) is kept in chrome.storage.local; the main token is never seen by the extension.
 * Used by the service worker, the popup, the recorder page and the inline player (extension pages only).
 */
const KEY = 'formrec.pairing'

export async function pairing() {
  const got = await chrome.storage.local.get(KEY)
  const p = got[KEY]
  return p && typeof p.port === 'number' && typeof p.token === 'string' ? p : null
}

export function baseOf(p) {
  return `http://127.0.0.1:${p.port}`
}

export async function forget() {
  await chrome.storage.local.remove(KEY)
}

export function browserName() {
  const ua = navigator.userAgent
  if (/Edg\//.test(ua)) return 'edge'
  if (/Firefox\//.test(ua)) return 'firefox'
  if (/Chrome\//.test(ua)) return 'chrome'
  return 'other'
}

/** Spend a pairing code ("<port>-ABCD-EFGH") and keep the token FormRec returns. */
export async function pair(input, parsePairing) {
  const parsed = parsePairing(input)
  if (!parsed) throw new Error('That does not look like a FormRec pairing code (for example 51234-ABCD-EFGH).')
  const browser = browserName()
  const name = `${browser === 'edge' ? 'Edge' : browser === 'firefox' ? 'Firefox' : 'Chrome'} on this computer`
  const res = await fetch(`http://127.0.0.1:${parsed.port}/api/extension/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: parsed.code, name, browser }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : `FormRec answered ${res.status}`)
  const value = { port: parsed.port, token: body.token, browserId: body.browser?.id, name }
  await chrome.storage.local.set({ [KEY]: value })
  return value
}

/** A call to /api/extension/x/<path> with this browser's token. */
export async function x(p, path, init = {}) {
  const headers = { ...(init.headers || {}), Authorization: `Bearer ${p.token}` }
  if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
  const res = await fetch(`${baseOf(p)}/api/extension/x/${path}`, { ...init, headers })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const error = new Error(typeof body.error === 'string' ? body.error : `FormRec answered ${res.status}`)
    error.status = res.status
    error.body = body
    throw error
  }
  return body
}

export function mediaUrl(p, id, file) {
  return `${baseOf(p)}/api/extension/x/recordings/${encodeURIComponent(id)}/media/${encodeURIComponent(file)}?token=${encodeURIComponent(p.token)}`
}
