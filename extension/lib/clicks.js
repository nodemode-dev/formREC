/*
 * Click positions for automatic zoom (FormRec's autozoom feature): while a tab records, where in the tab the person
 * clicked and when, so the recording can zoom to the action. Only the tab being recorded is read, with the same
 * chrome.scripting injection the camera bubble and Bug report mode use (activeTab, granted when the person starts the
 * recording): no new permission. Nothing but a position, a time, a button and the page's size is kept: no element,
 * text or URL. The service worker keeps the list in storage.session and sends it to FormRec when the take is saved
 * (POST recordings/:id/clicks, like the bug report), where it becomes the take's clicks.jsonl.
 *
 * clickCapture and clickRelease are serialised by executeScript (no closures). The helpers below are shared with the tests.
 */

/** What one take keeps at most (the server keeps at most as many). */
export const MAX_CLICKS = 5000

/** Runs in the recorded page (extension isolated world): report each pointer press to the service worker. */
export function clickCapture(channel) {
  const flag = `__formrecClicks_${channel}`
  if (window[flag]) return
  const onDown = (e) => {
    try {
      chrome.runtime.sendMessage({ type: 'formrec-click', channel, t: Date.now(), x: e.clientX, y: e.clientY, w: window.innerWidth, h: window.innerHeight, button: e.button })
    } catch {
      // the extension was reloaded or the page is going away: nothing to report
    }
  }
  window.addEventListener('pointerdown', onDown, true)
  window[flag] = () => window.removeEventListener('pointerdown', onDown, true)
}

/** Runs in the recorded page: stop reporting. */
export function clickRelease(channel) {
  const flag = `__formrecClicks_${channel}`
  if (typeof window[flag] === 'function') window[flag]()
  delete window[flag]
}

/** One report from the page as a clicks.jsonl line placed on the take's timeline, or null when it is not a click on the page. */
export function clickLine(raw, startedAt) {
  if (!raw || typeof raw !== 'object') return null
  const { t, x, y, w, h } = raw
  if (![t, x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) return null
  if (w <= 0 || h <= 0 || x < 0 || y < 0 || x > w || y > h) return null
  const atMs = Math.round(t - startedAt)
  if (atMs < 0) return null
  return { t: atMs, x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), button: raw.button === 2 ? 'right' : raw.button === 1 ? 'middle' : 'left', source: 'extension' }
}

/** The list with a new line added, never longer than MAX_CLICKS. */
export function addClick(lines, line) {
  if (!line || lines.length >= MAX_CLICKS) return lines
  return [...lines, line]
}
