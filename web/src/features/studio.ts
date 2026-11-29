/**
 * The studio feature's client side, registered through ./registry.ts when this module loads:
 * - the studio's commands and their shortcuts (R1-52), run on the open studio (../studio-control.ts);
 * - the Settings section "Recording extras": countdown, time limit, two-hour check-in, hidden controls, quality (R1-30, R1-35, R1-37, R1-38, R1-39);
 * - a route for the 0.4.0 layouts, #/record/<layout> (meeting, presentation, canvas, screen-only);
 * - a player layer that reads the take's studio.json: Live Rewind trims are skipped (R1-34), the camera bubble is
 *   hidden while the camera was off (R1-19) or when the camera is part of the picture (R1-44, R1-57);
 * - a recording action that restores trimmed footage.
 */
import { api, authHeaders } from '../api.js'
import { h } from '../dom.js'
import { toggle } from '../view-kit.js'
import { commands, playerLayers, recordingActions, settingsSections, viewRoutes } from './registry.js'
import { DESKTOP_ACTIONS, DESKTOP_COMMANDS, SHORTCUTS, inRanges, skipTo, type Layout, type Range } from '../studio-logic.js'
import { runStudio } from '../studio-control.js'
import { loadSettings, saveSettings, TWO_HOURS } from '../studio-settings.js'
import { sicon } from '../studio-icons.js'
import { studioView } from '../studio.js'
// The player's Export with sound and Capture panel register themselves.
import '../capture-player.js'

for (const s of SHORTCUTS) {
  commands.add({
    id: s.id,
    label: s.label,
    shortcut: s.shortcut,
    run: () => {
      if (s.id === 'studio.open') { location.hash = '#/record'; return }
      if (!runStudio(s.id) && s.id === 'studio.start') location.hash = '#/record'
    },
  })
}

for (const c of DESKTOP_COMMANDS) commands.add({ id: c.id, label: c.label, run: () => { runStudio(c.id) } })

// The desktop app's floating controls (desktop feature): window event formrec:desktop-control with detail.action.
window.addEventListener('formrec:desktop-control', (e) => {
  const action = (e as CustomEvent<{ action?: unknown }>).detail?.action
  const id = typeof action === 'string' && Object.hasOwn(DESKTOP_ACTIONS, action) ? DESKTOP_ACTIONS[action] : undefined
  if (!id) return
  if (!runStudio(id) && (id === 'studio.start' || id === 'studio.start-stop')) location.hash = '#/record'
})

viewRoutes.add({
  id: 'studio-layout',
  // ?meeting=<id>: the integrations calendar's Record link (src/features/integrations/calendar.ts) names its meeting.
  pattern: /^\/record\/(screen-only|meeting|presentation|canvas)(?:\?meeting=m-[a-f0-9]{16})?$/,
  title: 'Studio',
  view: (m) => studioView((m[1] === 'screen-only' ? 'screen' : m[1]) as Layout),
})

function choice(attr: string, options: [string, string][], value: string, onChange: (v: string) => void): HTMLSelectElement {
  const s = h('select', { [attr]: '' }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
  s.value = value
  s.addEventListener('change', () => onChange(s.value))
  return s
}

settingsSections.add({
  id: 'studio',
  title: 'Recording extras',
  order: 10,
  icon: () => sicon('keyboard', 18),
  render: () => {
    const now = loadSettings()
    const checkInput = h('input', { 'data-studio-setting': 'check-in' }) as HTMLInputElement
    checkInput.checked = now.checkInMs > 0
    checkInput.addEventListener('change', () => saveSettings({ checkInMs: checkInput.checked ? TWO_HOURS : 0 }))
    const hideInput = h('input', { 'data-studio-setting': 'hide-controls' }) as HTMLInputElement
    hideInput.checked = now.hideControls
    hideInput.addEventListener('change', () => saveSettings({ hideControls: hideInput.checked }))
    const row = (label: string, detail: string, control: HTMLElement) =>
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, detail)), control)
    return h('div', { class: 'settings-group studio-settings', 'data-studio-settings': '' },
      row('Countdown', 'Seconds counted before a take starts and after a pause or rewind.',
        choice('data-studio-setting-countdown', [['0', 'Off'], ['3', '3 seconds'], ['5', '5 seconds'], ['10', '10 seconds']], String(now.countdownS), (v) => saveSettings({ countdownS: Number(v) }))),
      row('Time limit', 'Stop a take on its own at this length; the timer counts down to it.',
        choice('data-studio-setting-limit', [['0', 'No limit'], ['5', '5 minutes'], ['15', '15 minutes'], ['30', '30 minutes'], ['60', '1 hour']], String(now.limitMin), (v) => saveSettings({ limitMin: Number(v) }))),
      row('Two-hour check-in', 'Pause every two hours and ask whether you are still recording on purpose.', toggle(checkInput)),
      row('Hide the controls while recording', 'The bar keeps its place; the shortcuts still work (Alt+Shift+P pause, Alt+Shift+S stop, Alt+Shift+C cancel).', toggle(hideInput)),
      row('Quality', 'Capture size and bitrate for screen and camera. Small regions record at their own size.',
        choice('data-studio-setting-quality', [['720p', '720p'], ['1080p', '1080p'], ['1440p', '1440p'], ['2160p', '4K (2160p)']], now.quality, (v) => saveSettings({ quality: v as never }))),
      h('div', { class: 'settings-row studio-shortcuts' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Shortcuts'), h('span', {}, 'Work while no text field has focus.')),
        h('ul', { class: 'studio-keys', 'data-studio-shortcuts': '' }, ...SHORTCUTS.map((s) => h('li', {}, h('kbd', {}, s.shortcut.split('+').map((k) => (k === 'alt' ? 'Alt' : k === 'shift' ? 'Shift' : k.toUpperCase())).join('+')), h('span', {}, s.label.replace(/^Studio: /, '')))))),
    )
  },
})

interface Meta { trims: Range[]; cameraOff: Range[]; composedCamera: boolean; layout: string }

async function meta(id: string): Promise<Meta | null> {
  const res = await fetch(`/api/studio/takes/${encodeURIComponent(id)}`, { headers: authHeaders() })
  return res.ok ? ((await res.json()) as Meta | null) : null
}

playerLayers.add({
  id: 'studio-take',
  order: 5,
  place: 'stage',
  render: (ctx) => {
    if (ctx.demo || ctx.rec.source !== 'person') return null
    const el = h('div', { class: 'studio-player-layer', 'data-studio-player': '', 'aria-hidden': 'true' })
    void meta(ctx.rec.id).then((m) => {
      if (!m || ctx.signal.aborted) return
      el.dataset['layout'] = m.layout
      el.dataset['trims'] = String(m.trims.length)
      const bubble = (ms: number): void => {
        const hidden = m.composedCamera || inRanges(ms, m.cameraOff)
        const want = hidden ? 'hidden' : 'shown'
        if (ctx.stage.dataset['studioBubble'] !== want) ctx.stage.dataset['studioBubble'] = want
      }
      bubble(ctx.now())
      ctx.onTime((ms) => {
        bubble(ms)
        const to = skipTo(ms, m.trims)
        if (to !== undefined) ctx.seek(Math.min(to, ctx.rec.durationMs))
      })
    }, () => undefined)
    return el
  },
})

recordingActions.add({
  id: 'studio-restore-trims',
  label: 'Restore trimmed footage',
  order: 60,
  when: (rec) => rec.source === 'person',
  run: async (rec) => {
    await api.json(`/api/studio/takes/${encodeURIComponent(rec.id)}/trims`, 'DELETE')
    if (location.hash === `#/f/${rec.id}`) window.dispatchEvent(new HashChangeEvent('hashchange'))
  },
})
