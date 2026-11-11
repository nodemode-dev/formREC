/**
 * The wtdiff feature's client side: the player's Freshness panel for recordings an agent made from a walkthrough
 * (web/src/wtdiff-panel.ts). The library card's badge is drawn by the library view from its overview.
 */
import { playerPanels } from './registry.js'
import { freshnessPanel } from '../wtdiff-panel.js'

playerPanels.add({ id: 'freshness', title: 'Freshness', order: 75, render: freshnessPanel, when: (ctx) => ctx.rec.source === 'agent' && ctx.rec.video === 'video.webm' })
