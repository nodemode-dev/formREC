/**
 * The variants feature's client side: the player's Variants panel for recordings an agent made from a walkthrough
 * (web/src/variants-panel.ts).
 */
import { playerPanels } from './registry.js'
import { variantsPanel } from '../variants-panel.js'

playerPanels.add({ id: 'variants', title: 'Variants', order: 78, render: variantsPanel, when: (ctx) => ctx.rec.source === 'agent' && ctx.rec.video === 'video.webm' })
