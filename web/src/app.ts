import { token } from './api.js'
import { h } from './dom.js'
import { libraryView } from './library.js'
import { playerView } from './player.js'
import { recorderView } from './recorder.js'

async function route(): Promise<void> {
  const view = document.getElementById('view')
  if (!view) return
  const hash = location.hash.replace(/^#/, '') || '/'
  try {
    const player = /^\/f\/([a-z0-9-]+)$/.exec(hash)
    const next = player?.[1] ? await playerView(player[1]) : hash === '/record' ? recorderView() : await libraryView()
    view.replaceChildren(next)
  } catch (error) {
    view.replaceChildren(h('p', { class: 'error' }, (error as Error).message))
  }
}

token()
window.addEventListener('hashchange', () => void route())
void route()
