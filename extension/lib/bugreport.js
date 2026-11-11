/*
 * Bug report mode (Loom's R2-37): while a tab records with Bug report on, the tab's console messages, uncaught errors,
 * failed requests and the browser's details are kept and saved with the recording (FormRec's extension.json sidecar),
 * so the player can show them on the timeline and the AI bug report and the issue made from it carry them.
 *
 * How it captures, and why not chrome.debugger: the service worker injects two small functions with
 * chrome.scripting.executeScript, which the extension already holds (with activeTab, granted when the person starts the
 * tab recording). pageHook runs in the page's own world and wraps console.*, fetch and XMLHttpRequest and listens for
 * error and unhandledrejection; relay runs in the extension's isolated world and passes what pageHook reports to the
 * service worker. chrome.debugger would also see workers, iframes and every request, but it needs the "debugger"
 * permission (Chrome warns "Access the page debugger backend" at install, the highest-risk warning there is) and puts a
 * "FormRec started debugging this browser" bar on every window for the whole take. The hook needs no new permission
 * and reads only the tab being recorded. What it cannot see, stated in the player panel too: messages logged before
 * recording started, workers and cross-origin iframes, the bodies of requests, and the tab after it navigates to
 * another site (activeTab ends there; same-site navigations are hooked again).
 *
 * Everything here is plain functions: pageHook and relay are serialised by executeScript (no closures), and the pure
 * helpers below are shared with the tests.
 */

/** Caps: what one take keeps at most. */
export const LIMITS = { console: 1000, network: 1000, navigations: 200, text: 2000, url: 2000 }

const SECRET_PARAM = /^(access_?token|token|auth|authorization|key|api_?key|apikey|code|password|passwd|pwd|secret|session|sessionid|sid|sig|signature|jwt|state|client_secret)$/i

/** A URL with the values of secret-looking query parameters (token, key, code, password...) replaced by "redacted". */
export function redactUrl(raw) {
  const text = String(raw ?? '').slice(0, LIMITS.url)
  let u
  try {
    u = new URL(text)
  } catch {
    return text
  }
  if (u.username || u.password) {
    u.username = ''
    u.password = ''
  }
  for (const name of [...u.searchParams.keys()]) if (SECRET_PARAM.test(name)) u.searchParams.set(name, 'redacted')
  u.hash = u.hash && /token|key|code|secret/i.test(u.hash) ? '#redacted' : u.hash
  return u.toString()
}

const LEVELS = new Set(['error', 'warn', 'info', 'log', 'debug'])

/** One entry from pageHook, checked and placed on the take's timeline (ms from when recording started). */
export function normaliseEntry(raw, startedAt) {
  if (!raw || typeof raw !== 'object' || typeof raw.t !== 'number') return null
  const atMs = Math.max(0, Math.round(raw.t - startedAt))
  if (raw.kind === 'console') {
    const level = LEVELS.has(raw.level) ? raw.level : 'log'
    const out = { atMs, level, source: ['console', 'exception', 'rejection'].includes(raw.source) ? raw.source : 'console', text: String(raw.text ?? '').slice(0, LIMITS.text) }
    if (typeof raw.url === 'string' && raw.url) out.url = redactUrl(raw.url)
    if (Number.isInteger(raw.line)) out.line = raw.line
    if (typeof raw.stack === 'string' && raw.stack) out.stack = raw.stack.slice(0, LIMITS.text)
    return { list: 'console', entry: out }
  }
  if (raw.kind === 'network') {
    const status = Number.isInteger(raw.status) ? raw.status : 0
    if (status > 0 && status < 400) return null
    const out = {
      atMs,
      kind: ['fetch', 'xhr', 'resource'].includes(raw.via) ? raw.via : 'fetch',
      method: String(raw.method ?? 'GET').toUpperCase().slice(0, 12),
      url: redactUrl(raw.url),
      status,
    }
    if (typeof raw.error === 'string' && raw.error) out.error = raw.error.slice(0, 300)
    if (typeof raw.ms === 'number' && raw.ms >= 0) out.durationMs = Math.round(raw.ms)
    return { list: 'network', entry: out }
  }
  if (raw.kind === 'navigation' && typeof raw.url === 'string') return { list: 'navigations', entry: { atMs, url: redactUrl(raw.url) } }
  return null
}

/** The take's bug report as it grows; add() keeps the caps and says when something was dropped. */
export function emptyReport(startedAt, device, page) {
  return { version: 1, source: 'extension', startedAt, device: device ?? {}, page: page ?? {}, console: [], network: [], navigations: [], truncated: false }
}

export function addEntries(report, raws) {
  for (const raw of raws ?? []) {
    const got = normaliseEntry(raw, report.startedAt)
    if (!got) continue
    const list = report[got.list]
    if (list.length >= LIMITS[got.list]) {
      report.truncated = true
      continue
    }
    list.push(got.entry)
  }
  return report
}

/**
 * The report as JSON under FormRec's request limit (1 MB): stacks go first, then the oldest debug, log and info lines;
 * errors, warnings and failed requests are the last to go. Marks the report truncated when anything was dropped.
 */
export function fitReport(report, maxBytes = 900_000) {
  const size = (r) => new TextEncoder().encode(JSON.stringify(r)).length
  let out = { ...report, console: [...report.console], network: [...report.network] }
  if (size(out) <= maxBytes) return out
  out = { ...out, truncated: true, console: out.console.map(({ stack: _s, ...rest }) => rest) }
  let total = size(out)
  const cost = (entry) => size(entry) + 1
  for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
    if (total <= maxBytes) break
    const keep = []
    for (const c of out.console) {
      if (total > maxBytes && c.level === level) total -= cost(c)
      else keep.push(c)
    }
    out.console = keep
  }
  while (total > maxBytes && out.network.length > 0) total -= cost(out.network.shift())
  return out
}

/** Runs in the extension's isolated world: the page's reports, batched, to the service worker. */
export function relay(channel) {
  const key = `__formrecRelay_${channel}`
  if (globalThis[key]) return
  globalThis[key] = true
  let batch = []
  let timer = 0
  const flush = () => {
    timer = 0
    if (batch.length === 0) return
    const entries = batch
    batch = []
    try {
      chrome.runtime.sendMessage({ type: 'formrec-bug', channel, entries }).catch(() => undefined)
    } catch {
      // the extension was reloaded: nothing to send to
    }
  }
  document.addEventListener(channel, (event) => {
    let entry
    try {
      entry = JSON.parse(String(event.detail))
    } catch {
      return
    }
    if (batch.length < 200) batch.push(entry)
    if (!timer) timer = setTimeout(flush, 400)
  })
  addEventListener('pagehide', flush)
}

/** Runs in the page's own world (no chrome.* here): wraps console, fetch and XHR and reports through a DOM event. */
export function pageHook(channel) {
  const key = Symbol.for(`formrec.bug.${channel}`)
  if (window[key]) return
  const state = { on: true }
  window[key] = state
  const emit = (entry) => {
    if (!state.on) return
    try {
      document.dispatchEvent(new CustomEvent(channel, { detail: JSON.stringify({ t: Date.now(), ...entry }) }))
    } catch {
      // a value that cannot be written as JSON: dropped
    }
  }
  const show = (v) => {
    if (typeof v === 'string') return v
    if (v instanceof Error) return `${v.name}: ${v.message}`
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  for (const level of ['error', 'warn', 'info', 'log', 'debug']) {
    const original = console[level]
    if (typeof original !== 'function') continue
    console[level] = function (...args) {
      emit({ kind: 'console', level, source: 'console', text: args.map(show).join(' ').slice(0, 2000) })
      return original.apply(this, args)
    }
  }
  addEventListener('error', (e) => {
    const el = e.target
    if (el && el !== window && (el.src || el.href)) {
      emit({ kind: 'network', via: 'resource', method: 'GET', url: String(el.src || el.href), status: 0, error: `${String(el.tagName || 'resource').toLowerCase()} failed to load` })
      return
    }
    emit({ kind: 'console', level: 'error', source: 'exception', text: String(e.message || 'Uncaught error'), url: e.filename || '', line: e.lineno || undefined, stack: e.error && e.error.stack ? String(e.error.stack) : '' })
  }, true)
  addEventListener('unhandledrejection', (e) => {
    const r = e.reason
    emit({ kind: 'console', level: 'error', source: 'rejection', text: show(r), stack: r && r.stack ? String(r.stack) : '' })
  })
  const realFetch = window.fetch
  if (typeof realFetch === 'function') {
    window.fetch = function (input, init) {
      const started = Date.now()
      const method = (init && init.method) || (input && input.method) || 'GET'
      const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      const absolute = (() => { try { return new URL(url, location.href).href } catch { return url } })()
      return realFetch.apply(this, arguments).then((res) => {
        if (!res.ok) emit({ kind: 'network', via: 'fetch', method, url: absolute, status: res.status, ms: Date.now() - started })
        return res
      }, (error) => {
        emit({ kind: 'network', via: 'fetch', method, url: absolute, status: 0, error: String((error && error.message) || error), ms: Date.now() - started })
        throw error
      })
    }
  }
  const XHR = window.XMLHttpRequest
  if (XHR && XHR.prototype) {
    const open = XHR.prototype.open
    const send = XHR.prototype.send
    XHR.prototype.open = function (method, url) {
      this.__formrec = { method: String(method || 'GET'), url: (() => { try { return new URL(url, location.href).href } catch { return String(url) } })() }
      return open.apply(this, arguments)
    }
    XHR.prototype.send = function () {
      const info = this.__formrec
      if (info) {
        const started = Date.now()
        this.addEventListener('loadend', () => {
          if (this.status === 0 || this.status >= 400) emit({ kind: 'network', via: 'xhr', method: info.method, url: info.url, status: this.status, error: this.status === 0 ? 'the request did not complete (network error, blocked or cancelled)' : '', ms: Date.now() - started })
        })
      }
      return send.apply(this, arguments)
    }
  }
  emit({ kind: 'navigation', url: location.href })
}

/** Turns the hook off at the end of the take (the wrappers stay, silent, until the page reloads). */
export function pageUnhook(channel) {
  const state = window[Symbol.for(`formrec.bug.${channel}`)]
  if (state) state.on = false
}

/** The browser and device, read in the recorded tab. Only what a bug report needs; no fingerprinting extras. */
export function deviceInfo() {
  const n = navigator
  const brands = n.userAgentData && Array.isArray(n.userAgentData.brands) ? n.userAgentData.brands.filter((b) => !/not.?a.?brand/i.test(b.brand)).map((b) => `${b.brand} ${b.version}`).join(', ') : ''
  let timezone = ''
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    timezone = ''
  }
  return {
    userAgent: String(n.userAgent || '').slice(0, 400),
    browser: brands.slice(0, 200),
    platform: String((n.userAgentData && n.userAgentData.platform) || n.platform || '').slice(0, 60),
    mobile: Boolean(n.userAgentData && n.userAgentData.mobile),
    language: String(n.language || '').slice(0, 30),
    timezone: timezone.slice(0, 60),
    screen: { width: screen.width, height: screen.height, pixelRatio: Math.round((window.devicePixelRatio || 1) * 100) / 100 },
    viewport: { width: innerWidth, height: innerHeight },
    cores: Number.isInteger(n.hardwareConcurrency) ? n.hardwareConcurrency : undefined,
    memoryGb: typeof n.deviceMemory === 'number' ? n.deviceMemory : undefined,
    online: n.onLine !== false,
    url: location.href,
    title: document.title.slice(0, 200),
  }
}
