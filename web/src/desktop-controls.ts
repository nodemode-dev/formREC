/**
 * The floating recording controls (web/desktop-controls.html), in the shell's always-on-top `controls` window while a
 * take records (R1-35): the timer, pause or resume, stop, restart, cancel, draw and confetti. The shell marks the
 * window content-protected, so macOS and Windows leave it out of the screen recording. Each button sends one control
 * (`desktop_control`); the shell passes it to the studio, or to the overlay for draw and confetti.
 */
import { invoke, isControl, shownElapsed, timer, type Take } from './desktop-logic.js'
import { glyph } from './desktop-icons.js'
import { hideBrowserMenu } from './browser-menu.js'
import { holdPageWhile } from './reload-guard.js'

hideBrowserMenu()
holdPageWhile(() => true)
const root = document.querySelector<HTMLElement>('[data-desktop-controls]')
const time = document.querySelector<HTMLElement>('[data-desktop-timer]')
let take: Take | undefined
let receivedAt = 0

function tick(): void {
  if (time) {
    const text = timer(shownElapsed(take, receivedAt, Date.now()))
    if (time.textContent !== text) time.textContent = text
  }
}

root?.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-desktop-action]')
  let action = button?.dataset.desktopAction
  if (action === 'toggle-pause') action = take?.state === 'paused' ? 'resume' : 'pause'
  if (isControl(action)) void invoke('desktop_control', { action })
})
document.querySelector('[data-desktop-grip]')?.addEventListener('mousedown', (event) => {
  if ((event as MouseEvent).button === 0) void invoke('plugin:window|start_dragging', { label: 'controls' })
})

const hooks = window as unknown as { formrecDesktopState: (t: Take) => void; formrecControlsDraw: (on: boolean) => void }
hooks.formrecDesktopState = (next) => {
  take = next
  receivedAt = Date.now()
  if (root) root.dataset.state = next.state
  tick()
}
hooks.formrecControlsDraw = (on) => {
  document.querySelector('[data-desktop-action="draw"]')?.setAttribute('aria-pressed', String(Boolean(on)))
}

// The icons go into their reserved slots before the page is shown (body[data-ready]), so no frame lacks them.
for (const slot of document.querySelectorAll<HTMLElement>('[data-desktop-icon]')) {
  slot.replaceChildren(glyph((slot.dataset.desktopIcon ?? 'grip') as Parameters<typeof glyph>[0], 16))
}
// The take as it was when the shell opened this window (an initialization script), so the timer starts right.
const initial = (window as unknown as { formrecInitialTake?: Take }).formrecInitialTake
if (initial && typeof initial.state === 'string') hooks.formrecDesktopState(initial)
document.body.dataset.ready = 'true'
setInterval(tick, 250)
tick()
