import { token } from './api.js'
import { h } from './dom.js'
import { libraryView } from './library.js'
import { playerView } from './player.js'
import { recorderView } from './recorder.js'

/** Fired on window before a view is replaced; views release what they hold. */
export const LEAVE = 'formrec:leave'

let generation = 0

async function route(): Promise<void> {
  const view = document.getElementById('view')
  if (!view) return
  window.dispatchEvent(new Event(LEAVE))
  const mine = ++generation
  const hash = location.hash.replace(/^#/, '') || '/'
  let next: HTMLElement
  try {
    const player = /^\/f\/([a-z0-9-]+)$/.exec(hash)
    next = player?.[1] ? await playerView(player[1]) : hash === '/record' ? recorderView() : await libraryView()
  } catch (error) {
    next = h('p', { class: 'error' }, (error as Error).message)
  }
  // A slower, older route must not replace the view a newer one drew.
  if (mine === generation) view.replaceChildren(next)
}

token()
window.addEventListener('hashchange', () => void route())
void route()
