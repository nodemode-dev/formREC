/**
 * The keycast feature's client: the keystrokes layer over the player's picture (keycast-layer.ts) and the Keys panel
 * beside it (keycast-panel.ts). Share pages draw the same layer from keycast-share.ts. Styles: web/styles/keycast.css.
 */
import { playerLayers, playerPanels } from './registry.js'
import { keycastLayer } from '../keycast-layer.js'
import { keycastPanel } from '../keycast-panel.js'

playerLayers.add({ id: 'keycast', order: 70, place: 'stage', render: keycastLayer })
// A walkthrough has keys of its own; a person's recording may have the extension's. Others have nothing to show.
playerPanels.add({
  id: 'keycast',
  title: 'Keys',
  order: 72,
  when: (ctx) => Boolean(ctx.video) && (ctx.rec.source === 'person' || (ctx.rec.keys?.length ?? 0) > 0),
  render: keycastPanel,
})
