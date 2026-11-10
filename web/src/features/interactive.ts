/**
 * The interactive feature's client side: the demo editor route (#/interactive/<id>) and the recording action that
 * opens it from a library card or the player's More menu. The player itself is web/src/interactive-view.ts, shared
 * with the share page and the exported demo.
 */
import { recordingActions, viewRoutes } from './registry.js'
import { interactiveView } from '../interactive-editor.js'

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
