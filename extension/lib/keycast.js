/*
 * Keystrokes on screen: while a tab records with "Keystrokes" turned on, the shortcuts and named keys pressed in that tab
 * (Ctrl+K, Enter, Tab, Escape, arrows) are kept with the recording, so the player can draw them over the picture.
 *
 * What it never keeps: a plain character (a letter, digit, symbol or Space, with or without Shift), anything typed in a
 * password field or a field that expects a secret (current-password, new-password, one-time-code, cc-*), anything
 * while an input method is composing text, and AltGr combinations (on many keyboards they produce characters). Keys that
 * repeat because they are held are kept once. Letters in a shortcut are named from the physical key (event.code), so a
 * character the layout produces (Option+a on a Mac is "a with a ring") never reaches the label.
 *
 * How: the service worker injects keyHook with chrome.scripting.executeScript (permissions the extension already holds:
 * scripting and activeTab, granted when the person starts the tab recording). keyHook runs in the extension's isolated
 * world, listens for keydown on the document in the capture phase and sends batches to the service worker. It has no
 * closures (executeScript serialises it), so everything it needs is inside; tests drive it through its seam, the
 * document's listener and chrome.runtime.sendMessage.
 *
 * What cannot be seen: the tab after it navigates to another site (activeTab ends there; same-site navigations are
 * hooked again), cross-origin iframes, and keys the page stops before the capture phase.
 */

/** Caps: what one take keeps at most, and how much one batch carries. */
export const KEY_LIMITS = { keys: 2000, batch: 100 }

/** Runs in the extension's isolated world in the recorded tab: reports shortcuts and named keys, in batches. */
export function keyHook(channel) {
  const slot = `__formrecKeys_${channel}`
  if (globalThis[slot]) return
  const state = { on: true }
  globalThis[slot] = state
  const NAMED = {
    Enter: 'Enter', Tab: 'Tab', Escape: 'Esc', Backspace: 'Backspace', Delete: 'Delete', Home: 'Home', End: 'End', Insert: 'Insert',
    PageUp: 'Page Up', PageDown: 'Page Down', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  }
  const SYMBOLS = { Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`', Space: 'Space' }
  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'OS', 'Hyper', 'Super', 'Symbol', 'SymbolLock'])
  const SECRET_FIELD = /^(current-password|new-password|one-time-code|cc-)/i
  const secretField = (el) => {
    if (!el || typeof el !== 'object') return false
    if (String(el.type || '').toLowerCase() === 'password') return true
    const auto = typeof el.getAttribute === 'function' ? el.getAttribute('autocomplete') : ''
    return SECRET_FIELD.test(String(auto || '').trim())
  }
  const focused = () => {
    let el = document.activeElement
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
    return el
  }
  const labelOf = (e) => {
    if (e.isComposing || e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified' || e.repeat) return null
    if (MODIFIER_KEYS.has(e.key)) return null
    if (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph')) return null
    let name = NAMED[e.key]
    if (!name && /^F([1-9]|1[0-9]|2[0-4])$/.test(String(e.key))) name = e.key
    let character = false
    if (!name) {
      const code = String(e.code || '')
      if (/^Key[A-Z]$/.test(code)) name = code.slice(3)
      else if (/^Digit[0-9]$/.test(code)) name = code.slice(5)
      else if (SYMBOLS[code]) name = SYMBOLS[code]
      else return null
      character = true
    }
    const command = Boolean(e.ctrlKey || e.altKey || e.metaKey)
    if (character && !command) return null
    // Ctrl and Alt together is AltGr on Windows keyboards: a character, not a shortcut.
    if (character && e.ctrlKey && e.altKey && !e.metaKey) return null
    const mods = [e.ctrlKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : '', e.metaKey ? 'Meta' : ''].filter(Boolean)
    return [...mods, name].join('+')
  }
  let batch = []
  let timer = 0
  const flush = () => {
    timer = 0
    if (batch.length === 0) return
    const keys = batch
    batch = []
    try {
      chrome.runtime.sendMessage({ type: 'formrec-keys', channel, keys }).catch(() => undefined)
    } catch {
      // the extension was reloaded: nothing to send to
    }
  }
  document.addEventListener('keydown', (e) => {
    if (!state.on) return
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (secretField(path[0] || e.target) || secretField(focused())) return
    const label = labelOf(e)
    if (!label) return
    if (batch.length < 100) batch.push({ t: Date.now(), label })
    if (!timer) timer = setTimeout(flush, 400)
  }, true)
  addEventListener('pagehide', flush)
}

/** Turns the hook off at the end of the take (the listener stays, silent, until the page reloads). */
export function keyUnhook(channel) {
  const state = globalThis[`__formrecKeys_${channel}`]
  if (state) state.on = false
}

/** One batch from keyHook, placed on the take's timeline (ms from when recording started); bad entries are dropped. */
export function normaliseKeys(raws, startedAt) {
  const out = []
  for (const raw of raws ?? []) {
    if (!raw || typeof raw !== 'object' || typeof raw.t !== 'number' || typeof raw.label !== 'string') continue
    const label = raw.label.slice(0, 40)
    if (label === '') continue
    out.push({ atMs: Math.max(0, Math.round(raw.t - startedAt)), label })
  }
  return out
}

/** Add a batch to the take's keys, keeping the cap. */
export function addKeys(keys, raws, startedAt) {
  const room = Math.max(0, KEY_LIMITS.keys - keys.length)
  return keys.concat(normaliseKeys(raws, startedAt).slice(0, room))
}
