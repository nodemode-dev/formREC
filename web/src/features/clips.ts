/**
 * The clips feature's client side: a Clips action on every recording with a picture (library card menu, the player's
 * More menu) and the #/clips/<id> view (../clips-view.ts) that lists the clips made from it and makes more.
 */
import { recordingActions, viewRoutes } from './registry.js'
import { clipsView } from '../clips-view.js'

viewRoutes.add({ id: 'clips', pattern: /^\/clips\/([a-z0-9-]+)$/, title: 'Clips', view: (match) => clipsView(match[1]!) })

recordingActions.add({
  id: 'clips',
  label: 'Short clips',
  order: 52,
  when: (rec) => Boolean(rec.video) || (rec.tracks ?? []).length > 0,
  run: (rec) => { location.hash = `#/clips/${rec.id}` },
})
