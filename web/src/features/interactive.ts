/**
 * The interactive feature's client side: the demo editor route (#/interactive/<id>) and the recording action that
 * opens it from a library card or the player's More menu. The player itself is web/src/interactive-view.ts, shared
 * with the share page and the exported demo.
 */
import { playerPanels, recordingActions, viewRoutes } from './registry.js'
import { h } from '../dom.js'
import { interactiveView } from '../interactive-editor.js'
import { insightsBlock } from '../interactive-insights.js'

/** The player's Demo insights panel: what viewers did with the recording's interactive demo (empty until it is built and shared). */
playerPanels.add({
  id: 'interactive-insights',
  title: 'Demo insights',
  order: 24,
  when: (ctx) => ctx.rec.chapters.length > 0,
  render(ctx) {
    const block = insightsBlock(ctx.rec.id)
    void block.load()
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void block.load() }, 30_000)
    ctx.signal.addEventListener('abort', () => window.clearInterval(timer))
    return h('div', { class: 'ive-panel', 'data-interactive-panel': 'insights' }, block.el)
  },
})

viewRoutes.add({
  id: 'interactive',
  pattern: /^\/interactive\/([a-z0-9][a-z0-9-]{0,80})$/,
  title: 'Interactive demo',
  view: (m) => interactiveView(m[1]!),
})

recordingActions.add({
  id: 'interactive',
  label: 'Interactive demo',
  order: 60,
  when: (rec) => rec.chapters.length > 0 && Boolean(rec.video ?? rec.tracks?.some((t) => t.kind === 'screen')),
  run: (rec) => {
    location.hash = `#/interactive/${encodeURIComponent(rec.id)}`
  },
})
