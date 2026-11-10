/**
 * The autozoom feature's client side (src/features/autozoom/index.ts is the server): the player's Zoom panel, which
 * lists where the action is, previews a zoom in the player and applies them (web/src/autozoom-panel.ts). Applied
 * zooms are annotate items, so the annotate player layer and exports draw them. The studio's and the extension's click
 * positions reach the server through PUT /api/autozoom/:id/clicks (web/src/annotate-studio.ts, extension/).
 */
import { playerPanels } from './registry.js'
import { zoomPanel } from '../autozoom-panel.js'

playerPanels.add({ id: 'autozoom', title: 'Zoom', order: 77, render: zoomPanel, when: (ctx) => ctx.video !== null && ctx.rec.mode !== 'audio' })
