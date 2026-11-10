import { api, token } from './api.js'
import { DEMOS } from './demos.js'
import { h } from './dom.js'
import { homeView } from './home.js'
import { libraryView } from './library.js'
import { markRoute, wireChrome } from './menus.js'
import { demoView, playerView } from './player.js'
import { studioView, type Mode } from './studio.js'

/** Fired on window before a view is replaced; views release what they hold. */
export const LEAVE = 'formrec:leave'

let generation = 0

async function route(): Promise<void> {
  const view = document.getElementById('view')
  if (!view) return
  window.dispatchEvent(new Event(LEAVE))
  const mine = ++generation
  const hash = location.hash.replace(/^#/, '') || '/'
  markRoute(hash)
  let next: HTMLElement
  try {
    const player = /^\/f\/([a-z0-9-]+)$/.exec(hash)
    const demo = /^\/demo\/([a-z0-9-]+)$/.exec(hash)
    const record = /^\/record(?:\?mode=(screen|camera|audio))?$/.exec(hash)
    if (player?.[1]) next = await playerView(player[1])
    else if (demo?.[1] && DEMOS.some((d) => d.id === demo[1])) next = await demoView(demo[1])
    else if (record) next = studioView(record[1] as Mode | undefined)
    else if (hash === '/library') next = await libraryView()
    else next = homeView()
  } catch (error) {
    next = h('p', { class: 'error' }, (error as Error).message)
  }
  // A slower, older route must not replace the view a newer one drew.
  if (mine === generation) view.replaceChildren(next)
}

token()
wireChrome()
void api.info().then((info) => {
  const slot = document.querySelector('[data-status="version"]')
  if (slot) slot.textContent = `FormRec ${info.version}`
}, () => undefined)
window.addEventListener('hashchange', () => void route())
void route()
