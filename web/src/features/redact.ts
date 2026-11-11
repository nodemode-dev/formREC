/**
 * The redact feature's client side: the player's Privacy panel (web/src/redact-panel.ts), for every recording
 * with a picture or a voice.
 */
import { playerPanels } from './registry.js'
import { privacyPanel } from '../redact-panel.js'

playerPanels.add({ id: 'privacy', title: 'Privacy', order: 78, render: privacyPanel })
