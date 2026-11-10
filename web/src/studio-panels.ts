/**
 * The studio's 0.4.0 panels and stage overlays, each built once with the view and updated in place:
 * speaker notes and the teleprompter (R1-43), unsaved takes to recover (R1-56, P-04), screenshots (R1-53),
 * the countdown (R1-30), the two-hour check-in (R1-38) and Live Rewind's trim sheet (R1-34, R2-05).
 * Overlays are absolutely positioned in the stage and shown with visibility, so nothing around them moves.
 */
import { authHeaders, token } from './api.js'
import { h } from './dom.js'
import { button, field, icon, length, relabel, toggle, when } from './view-kit.js'
import { sicon } from './studio-icons.js'
import { loadSettings, saveSettings } from './studio-settings.js'

/** The studio's own API calls (src/features/studio/index.ts), with the run's token. */
export async function studioApi<T>(path: string, method = 'GET', body?: unknown, raw?: Blob): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { ...authHeaders(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

function show(el: HTMLElement, on: boolean): void {
  if ((el.dataset['shown'] === 'true') !== on) el.dataset['shown'] = String(on)
}

/** A disclosure panel in the side column: closed by default, its count in the head (a reserved slot). */
function disclose(title: string, ic: SVGSVGElement, attr: string, body: (Node | null)[], count?: HTMLElement): HTMLDetailsElement {
  return h('details', { class: 'rv-panel rv-disclose', [attr]: '' },
    h('summary', { class: 'rv-panel-head' }, ic, h('span', { class: 'rv-panel-title' }, title), count ?? null, h('span', { class: 'rv-chev', 'aria-hidden': 'true' }, icon('back', 14))),
    h('div', { class: 'rv-panel-body' }, ...body),
  ) as HTMLDetailsElement
}

/* Speaker notes and teleprompter ---------------------------------------------------------------------------- */

export interface Notes {
  el: HTMLElement
  /** The teleprompter, an overlay of the stage. */
  prompter: HTMLElement
  toggle(): void
  /** Scrolls while recording, holds while paused. */
  running(on: boolean): void
}

export function notesPanel(signal: AbortSignal): Notes {
  const settings = loadSettings()
  const text = h('textarea', { rows: '5', placeholder: 'What you want to say. Only you see this: it is never recorded.', 'data-studio-notes': '' }) as HTMLTextAreaElement
  text.value = settings.notes
  const speed = h('input', { type: 'range', min: '0', max: '10', step: '1', value: String(settings.promptSpeed), 'data-studio-prompt-speed': '', 'aria-label': 'Scroll speed' }) as HTMLInputElement
  const onStage = h('input', { 'data-studio-prompt-toggle': '' }) as HTMLInputElement
  const lines = h('div', { class: 'studio-prompter-text', 'data-studio-prompter-text': '' })
  const prompter = h('div', { class: 'studio-prompter', 'data-studio-prompter': '', 'data-shown': 'false', 'aria-hidden': 'true' }, lines)
  const fill = (): void => { lines.textContent = text.value }
  fill()
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  text.addEventListener('input', () => {
    fill()
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveSettings({ notes: text.value }), 400)
  })
  speed.addEventListener('change', () => saveSettings({ promptSpeed: Number(speed.value) }))
  const set = (on: boolean): void => {
    onStage.checked = on
    show(prompter, on)
  }
  onStage.addEventListener('change', () => set(onStage.checked))
  let scrolling = false
  let last = 0
  /** The position kept as a fraction: the browser rounds scrollTop, so a slow speed (a fraction of a pixel a frame) would never move. */
  let position = 0
  const step = (t: number): void => {
    if (signal.aborted) return
    if (scrolling && prompter.dataset['shown'] === 'true') {
      const dt = last ? Math.min(100, t - last) : 0
      position = Math.min(position + (Number(speed.value) * 6 * dt) / 1000, Math.max(0, prompter.scrollHeight - prompter.clientHeight))
      prompter.scrollTop = position
    }
    last = t
    requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
  const el = disclose('Speaker notes', sicon('notes', 14), 'data-studio-notes-panel', [
    h('p', { class: 'rv-hint' }, 'Notes stay on this page and are never part of the recording. Show them on the stage as a teleprompter that scrolls while you record.'),
    field('Notes', text),
    h('div', { class: 'rv-row studio-row' }, h('label', { class: 'studio-inline' }, toggle(onStage), h('span', {}, 'Teleprompter on the stage')), h('label', { class: 'studio-inline' }, h('span', {}, 'Speed'), speed)),
  ])
  return {
    el,
    prompter,
    toggle: () => set(!onStage.checked),
    running: (on) => {
      scrolling = on
      if (on) last = 0
    },
  }
}

/* Unsaved takes --------------------------------------------------------------------------------------------- */

interface Take { id: string; title: string; createdAt: string; state: string; bytes: number; durationMs: number; live: boolean; recoverable: boolean; tracks: { id: string }[] }

export interface RecoverPanel { el: HTMLElement; refresh(): Promise<void> }

export function recoverPanel(current: () => string | undefined): RecoverPanel {
  const count = h('span', { class: 'rv-count', 'data-studio-recover-count': '' }, '0')
  const list = h('ul', { class: 'studio-takes', 'data-studio-recover-list': '' })
  const empty = h('li', { class: 'rv-upload-empty', 'data-studio-recover-empty': '' }, 'No unsaved takes. A take that is not saved (a crash, a closed tab) stays here until you recover or discard it.')
  const note = h('p', { class: 'rv-hint studio-note', 'data-studio-recover-note': '' }, '')
  list.append(empty)
  const rows = new Map<string, HTMLElement>()
  const row = (t: Take): HTMLElement => {
    const recover = button('Recover', 'save', { 'data-studio-recover': t.id })
    const discard = button('Discard', 'trash', { class: 'studio-danger', 'data-studio-discard': t.id })
    let armed = false
    recover.addEventListener('click', () => {
      recover.disabled = true
      void studioApi<{ id: string }>(`/api/sessions/${encodeURIComponent(t.id)}/recover`, 'POST', {}).then(
        (rec) => { location.hash = `#/f/${rec.id}` },
        (error: Error) => { note.textContent = `Could not recover: ${error.message}`; recover.disabled = false },
      )
    })
    discard.addEventListener('click', () => {
      if (!armed) { armed = true; relabel(discard, 'Discard for good'); discard.dataset['armed'] = 'true'; return }
      discard.disabled = true
      void studioApi(`/api/sessions/${encodeURIComponent(t.id)}`, 'DELETE').then(
        () => { note.textContent = `Discarded ${t.title}.`; void refresh() },
        (error: Error) => { note.textContent = `Could not discard: ${error.message}`; discard.disabled = false },
      )
    })
    return h('li', { class: 'studio-take', 'data-studio-take': t.id },
      h('div', { class: 'studio-take-text' },
        h('strong', {}, t.title),
        h('span', { class: 'rv-hint' }, `${when(t.createdAt)}, ${length(t.durationMs)}, ${(t.bytes / 1e6).toFixed(1)} MB, ${t.tracks.length} tracks${t.live ? ', may still be recording' : ''}`)),
      h('div', { class: 'studio-take-actions' }, t.recoverable && !t.live ? recover : null, t.live ? null : discard))
  }
  const refresh = async (): Promise<void> => {
    const { takes } = await studioApi<{ takes: Take[] }>('/api/sessions?unsaved=1')
    const mine = current()
    const shown = takes.filter((t) => t.id !== mine)
    const ids = new Set(shown.map((t) => t.id))
    for (const [id, el] of rows) if (!ids.has(id)) { el.remove(); rows.delete(id) }
    for (const t of shown) if (!rows.has(t.id)) { const el = row(t); rows.set(t.id, el); list.append(el) }
    empty.hidden = rows.size > 0
    count.textContent = String(rows.size)
    el.dataset['unsaved'] = String(rows.size)
  }
  const el = disclose('Unsaved takes', sicon('recover', 14), 'data-studio-recover-panel', [list, note], count)
  return { el, refresh }
}

/* Screenshots ----------------------------------------------------------------------------------------------- */

export interface Shot { id: string; title: string; width: number; height: number; createdAt: string; source: string }
export interface ShotsPanel { el: HTMLElement; refresh(): Promise<void>; add(blob: Blob, title: string, source: string): Promise<Shot> }

export function shotsPanel(): ShotsPanel {
  const count = h('span', { class: 'rv-count', 'data-studio-shots-count': '' }, '0')
  const list = h('ul', { class: 'studio-shots', 'data-studio-shots': '' })
  const empty = h('li', { class: 'rv-upload-empty' }, 'Screenshots you take (the camera button in the bar, or Alt+Shift+K) are kept here.')
  list.append(empty)
  const rows = new Map<string, HTMLElement>()
  const image = (id: string) => `/api/studio/screenshots/${encodeURIComponent(id)}/image?token=${encodeURIComponent(token())}`
  const row = (s: Shot): HTMLElement => {
    const remove = h('button', { type: 'button', class: 'studio-icon-btn', 'aria-label': 'Delete screenshot', 'data-studio-shot-delete': s.id }, icon('trash', 14))
    remove.addEventListener('click', () => void studioApi(`/api/studio/screenshots/${encodeURIComponent(s.id)}`, 'DELETE').then(() => refresh()))
    return h('li', { class: 'studio-shot', 'data-studio-shot': s.id },
      h('a', { href: image(s.id), target: '_blank', rel: 'noopener', class: 'studio-shot-thumb' },
        h('img', { src: image(s.id), width: '64', height: '36', alt: '', loading: 'lazy', decoding: 'async' })),
      h('div', { class: 'studio-take-text' }, h('strong', {}, s.title), h('span', { class: 'rv-hint' }, `${s.width} x ${s.height}, ${when(s.createdAt)}`)),
      remove)
  }
  const draw = (shots: Shot[]): void => {
    const ids = new Set(shots.map((s) => s.id))
    for (const [id, el] of rows) if (!ids.has(id)) { el.remove(); rows.delete(id) }
    for (const s of [...shots].reverse()) if (!rows.has(s.id)) { const el = row(s); rows.set(s.id, el); list.insertBefore(el, list.firstChild === empty ? empty.nextSibling : list.firstChild) }
    empty.hidden = rows.size > 0
    count.textContent = String(rows.size)
  }
  const refresh = async (): Promise<void> => draw((await studioApi<{ screenshots: Shot[] }>('/api/studio/screenshots')).screenshots.slice(0, 30))
  const el = disclose('Screenshots', sicon('shot', 14), 'data-studio-shots-panel', [list], count)
  return {
    el,
    refresh,
    add: async (blob, title, source) => {
      const shot = await studioApi<Shot>(`/api/studio/screenshots?title=${encodeURIComponent(title)}&source=${encodeURIComponent(source)}`, 'POST', undefined, blob)
      await refresh()
      return shot
    },
  }
}

/* Stage overlays: countdown, check-in, rewind ---------------------------------------------------------------- */

export interface Countdown { el: HTMLElement; run(seconds: number): Promise<boolean>; cancel(): void }

export function countdown(): Countdown {
  const digit = h('span', { class: 'studio-count-digit', 'data-studio-countdown-digit': '' }, '')
  const el = h('div', { class: 'studio-overlay studio-countdown', 'data-studio-countdown': '', 'data-shown': 'false', role: 'status', 'aria-live': 'assertive' },
    digit, h('span', { class: 'studio-count-hint' }, 'Click to cancel'))
  let stop: (() => void) | undefined
  el.addEventListener('click', () => stop?.())
  return {
    el,
    cancel: () => stop?.(),
    run: (seconds) => new Promise<boolean>((resolve) => {
      if (seconds <= 0) return resolve(true)
      let left = seconds
      digit.textContent = String(left)
      show(el, true)
      const timer = setInterval(() => {
        left -= 1
        if (left <= 0) { finish(true); return }
        digit.textContent = String(left)
      }, 1000)
      const finish = (go: boolean): void => {
        clearInterval(timer)
        stop = undefined
        show(el, false)
        resolve(go)
      }
      stop = () => finish(false)
    }),
  }
}

export interface CheckIn { el: HTMLElement; ask(elapsedText: string): Promise<'continue' | 'stop'> }

export function checkIn(): CheckIn {
  const text = h('span', { 'data-studio-checkin-text': '' }, '')
  const go = button('Keep recording', 'record', { class: 'primary', 'data-studio-checkin': 'continue' })
  const end = button('Stop here', 'stop', { 'data-studio-checkin': 'stop' })
  const el = h('div', { class: 'studio-overlay studio-sheet', 'data-studio-checkin-sheet': '', 'data-shown': 'false', role: 'alertdialog', 'aria-label': 'Still recording?' },
    h('strong', {}, 'Still recording?'), text, h('div', { class: 'rv-row studio-row' }, go, end))
  return {
    el,
    ask: (elapsed) => new Promise((resolve) => {
      text.textContent = `This take has run for ${elapsed}. It is paused until you choose.`
      show(el, true)
      const pick = (v: 'continue' | 'stop') => () => { show(el, false); resolve(v) }
      go.addEventListener('click', pick('continue'), { once: true })
      end.addEventListener('click', pick('stop'), { once: true })
    }),
  }
}

export interface Rewind { el: HTMLElement; open(preview: string | undefined, elapsedMs: number): Promise<number | undefined> }

/** Live Rewind: look back over the take and trim from the end; the trimmed footage is kept and skipped in playback. */
export function rewindSheet(): Rewind {
  const video = h('video', { class: 'studio-rewind-video', muted: true, playsinline: true, 'data-studio-rewind-video': '', width: '320', height: '180' }) as HTMLVideoElement
  video.muted = true
  const range = h('input', { type: 'range', min: '0', max: '0', step: '0.5', value: '0', 'data-studio-rewind-range': '', 'aria-label': 'Seconds to trim from the end' }) as HTMLInputElement
  const label = h('span', { class: 'studio-mono', 'data-studio-rewind-label': '' }, 'Trim 0 s')
  const trim = button('Trim and resume', 'scissors', { class: 'primary', 'data-studio-rewind': 'trim' })
  const resume = button('Resume', 'play', { 'data-studio-rewind': 'resume' })
  const el = h('div', { class: 'studio-overlay studio-sheet studio-rewind', 'data-studio-rewind-sheet': '', 'data-shown': 'false', role: 'dialog', 'aria-label': 'Rewind' },
    h('strong', {}, 'Rewind'),
    video,
    h('label', { class: 'studio-inline' }, range, label),
    h('span', { class: 'rv-hint' }, 'Trimmed footage is kept: the player skips it, and you can restore it from the recording\'s menu.'),
    h('div', { class: 'rv-row studio-row' }, trim, resume))
  let url: string | undefined
  let elapsed = 0
  const seek = (): void => {
    const back = Number(range.value)
    label.textContent = `Trim ${back.toFixed(1)} s`
    const at = Math.max(0, elapsed / 1000 - back)
    if (video.src && Number.isFinite(at)) { try { video.currentTime = at } catch { /* not seekable yet */ } }
  }
  range.addEventListener('input', seek)
  return {
    el,
    open: (preview, elapsedMs) => new Promise((resolve) => {
      elapsed = elapsedMs
      range.max = String(Math.floor(elapsedMs / 500) / 2)
      range.value = String(Math.min(5, Number(range.max)))
      url = preview
      if (url) video.src = url
      else video.removeAttribute('src')
      el.dataset['preview'] = String(Boolean(url))
      seek()
      show(el, true)
      const done = (v: number | undefined) => () => {
        trim.removeEventListener('click', onTrim)
        resume.removeEventListener('click', onResume)
        show(el, false)
        resolve(v)
      }
      const onTrim = (): void => done(Number(range.value) * 1000)()
      const onResume = done(undefined)
      trim.addEventListener('click', onTrim)
      resume.addEventListener('click', onResume)
    }),
  }
}
